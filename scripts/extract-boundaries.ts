import { posix } from "node:path";
import {
  Node,
  Project,
  ts,
  type CallExpression,
  type ClassDeclaration,
  type Decorator,
  type Expression,
  type ObjectLiteralExpression,
  type SourceFile,
} from "ts-morph";
import type { Citation, Evidence, HttpBoundaries } from "./schema.js";

const NEST_DECORATORS = new Map<string, HttpBoundaries["routes"][number]["method"]>([
  ["Get", "GET"],
  ["Post", "POST"],
  ["Put", "PUT"],
  ["Patch", "PATCH"],
  ["Delete", "DELETE"],
  ["Options", "OPTIONS"],
  ["Head", "HEAD"],
  ["All", "ALL"],
]);

const ROUTE_METHODS = new Map<string, HttpBoundaries["routes"][number]["method"]>([
  ["get", "GET"],
  ["post", "POST"],
  ["put", "PUT"],
  ["patch", "PATCH"],
  ["delete", "DELETE"],
  ["options", "OPTIONS"],
  ["head", "HEAD"],
  ["all", "ALL"],
]);

const CLIENT_METHODS = new Map<string, HttpBoundaries["clientRequests"][number]["method"]>([
  ["get", "GET"],
  ["post", "POST"],
  ["put", "PUT"],
  ["patch", "PATCH"],
  ["delete", "DELETE"],
  ["options", "OPTIONS"],
  ["head", "HEAD"],
  ["request", "REQUEST"],
]);

const NEXT_ROUTE_EXPORTS = new Set<HttpBoundaries["routes"][number]["method"]>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "HEAD",
]);

const NON_HTTP_RECEIVERS = new Set([
  "headers",
  "searchParams",
  "urlSearchParams",
  "params",
  "query",
  "cookies",
  "cache",
  "store",
  "map",
  "set",
  "weakMap",
  "formData",
  "localStorage",
  "sessionStorage",
  "Reflect",
  "db",
]);

const NEXT_ROUTE_FILE = /(?:^|\/)app\/(?:(.+)\/)?route\.(?:ts|tsx|js|jsx|mjs|cjs)$/i;

interface PrefixScope {
  directory: string;
  globalPrefix: string | null;
  versionType: HttpBoundaries["appPrefixes"][number]["versionType"];
  defaultVersion: string | null;
  excludedPaths: Set<string>;
}

function location(path: string, node: Node): Citation {
  return { path, startLine: node.getStartLineNumber(), endLine: node.getEndLineNumber() };
}

function callSegmentLocation(path: string, call: CallExpression): Citation {
  const callee = call.getExpression();
  if (Node.isPropertyAccessExpression(callee)) {
    return {
      path,
      startLine: callee.getNameNode().getStartLineNumber(),
      endLine: call.getEndLineNumber(),
    };
  }
  return location(path, call);
}

function unwrapExpression(node: Node | undefined): Expression | undefined {
  let current = node;
  while (current && (
    Node.isParenthesizedExpression(current) ||
    Node.isAsExpression(current) ||
    Node.isTypeAssertion(current) ||
    Node.isSatisfiesExpression(current) ||
    Node.isNonNullExpression(current)
  )) {
    current = current.getExpression();
  }
  return Node.isExpression(current) ? current : undefined;
}

function expressionText(node: Node | undefined): string | null {
  const expr = unwrapExpression(node);
  if (!expr) return null;
  if (Node.isStringLiteral(expr) || Node.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.getLiteralValue();
  }
  if (Node.isTemplateExpression(expr)) {
    const staticParts = [
      expr.getHead().getLiteralText(),
      ...expr.getTemplateSpans().map((span) => span.getLiteral().getLiteralText()),
    ].join("");
    if (!/[a-zA-Z0-9/]/.test(staticParts)) return null;
    const raw = expr.getText().slice(1, -1).trim();
    return raw || null;
  }
  return null;
}

function normalizeUrlPart(value: string): string {
  return value.replace(/^\/+|\/+$/g, "");
}

export function joinEndpointPath(...parts: Array<string | null | undefined>): string {
  const clean: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    if (/^https?:\/\//i.test(part)) {
      clean.length = 0;
      clean.push(part.replace(/\/+$/g, ""));
      continue;
    }
    const trimmed = normalizeUrlPart(part);
    if (trimmed) clean.push(trimmed);
  }
  if (!clean.length) return "/";
  if (/^https?:\/\//i.test(clean[0])) return clean.join("/");
  return `/${clean.join("/")}`;
}

function joinClientUrl(baseUrl: string | null, rawPath: string): string {
  if (/^https?:\/\//i.test(rawPath)) return rawPath;
  if (!baseUrl) return rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  if (/^https?:\/\//i.test(baseUrl)) {
    const cleanBase = baseUrl.replace(/\/+$/g, "");
    const cleanPath = rawPath.replace(/^\/+/, "");
    return cleanPath ? `${cleanBase}/${cleanPath}` : cleanBase;
  }
  const cleanBase = baseUrl.replace(/\/+$/g, "");
  const normalizedBase = cleanBase.startsWith("/") ? cleanBase : `/${cleanBase}`;
  if (!rawPath || rawPath === "/") return normalizedBase;
  if (rawPath.startsWith("?")) return `${normalizedBase}${rawPath}`;
  const cleanPath = rawPath.replace(/^\/+/, "");
  return `${normalizedBase}/${cleanPath}`;
}

function looksLikeHttpPath(value: string): boolean {
  return value.startsWith("/") || /^https?:\/\//i.test(value) || value.includes("/api");
}

function propertyName(prop: Node): string | undefined {
  if (!Node.isPropertyAssignment(prop)) return undefined;
  const keyNode = prop.getNameNode();
  return Node.isStringLiteral(keyNode) ? keyNode.getLiteralValue() : prop.getName();
}

function objectPropertyExpression(obj: ObjectLiteralExpression, name: string): Expression | undefined {
  for (const prop of obj.getProperties()) {
    if (Node.isPropertyAssignment(prop) && propertyName(prop) === name) {
      return prop.getInitializer();
    }
  }
  return undefined;
}

function objectPropertyString(obj: ObjectLiteralExpression, name: string): string | null {
  return expressionText(objectPropertyExpression(obj, name));
}

export function nearestPackageDir(filePath: string, packageDirs: string[]): string {
  let best = ".";
  for (const dir of packageDirs) {
    if (dir === ".") continue;
    if (filePath.startsWith(`${dir}/`) && dir.length > best.length) best = dir;
  }
  return best;
}

function extractProxyConfigFile(
  project: Project,
  filePath: string,
  contents: string,
): HttpBoundaries["proxies"] {
  const proxies: HttpBoundaries["proxies"] = [];
  const source = project.createSourceFile(`/__boundary__/${filePath}`, contents, {
    overwrite: true,
    scriptKind: ts.ScriptKind.JSON,
  });
  const rootObj = source.getDescendantsOfKind(ts.SyntaxKind.ObjectLiteralExpression)[0];
  if (!rootObj) return proxies;

  for (const prop of rootObj.getProperties()) {
    if (!Node.isPropertyAssignment(prop)) continue;
    const sourcePath = propertyName(prop);
    if (!sourcePath?.startsWith("/")) continue;
    const init = unwrapExpression(prop.getInitializer());
    const destination = init && Node.isStringLiteral(init)
      ? init.getLiteralValue()
      : init && Node.isObjectLiteralExpression(init)
        ? objectPropertyString(init, "target")
        : null;
    if (!destination) continue;
    proxies.push({
      source: location(filePath, prop),
      framework: "angular-proxy",
      sourcePath,
      destination,
    });
  }
  return proxies;
}

function extractJsConfigProxies(
  project: Project,
  filePath: string,
  contents: string,
  kind: "next" | "vite",
): HttpBoundaries["proxies"] {
  const proxies: HttpBoundaries["proxies"] = [];
  const source = project.createSourceFile(`/__boundary__/${filePath}`, contents, { overwrite: true });

  if (kind === "next") {
    for (const node of source.getDescendants()) {
      const isRewrites = (Node.isPropertyAssignment(node) || Node.isMethodDeclaration(node)) &&
        node.getName() === "rewrites";
      if (!isRewrites) continue;
      for (const obj of node.getDescendantsOfKind(ts.SyntaxKind.ObjectLiteralExpression)) {
        const sourcePath = objectPropertyString(obj, "source");
        const destination = objectPropertyString(obj, "destination");
        if (!sourcePath || !destination) continue;
        proxies.push({
          source: location(filePath, obj),
          framework: "next-rewrite",
          sourcePath,
          destination,
        });
      }
    }
    return proxies;
  }

  for (const prop of source.getDescendantsOfKind(ts.SyntaxKind.PropertyAssignment)) {
    if (prop.getName() !== "proxy") continue;
    const init = unwrapExpression(prop.getInitializer());
    if (!init || !Node.isObjectLiteralExpression(init)) continue;
    for (const entry of init.getProperties()) {
      if (!Node.isPropertyAssignment(entry)) continue;
      const sourcePath = propertyName(entry);
      if (!sourcePath?.startsWith("/")) continue;
      const entryInit = unwrapExpression(entry.getInitializer());
      const destination = entryInit && Node.isObjectLiteralExpression(entryInit)
        ? objectPropertyString(entryInit, "target")
        : expressionText(entryInit);
      if (!destination) continue;
      proxies.push({
        source: location(filePath, entry),
        framework: "vite-proxy",
        sourcePath,
        destination,
      });
    }
  }
  return proxies;
}

function parseNestAppPrefixes(
  sources: SourceFile[],
  packageDirs: string[],
): { appPrefixes: HttpBoundaries["appPrefixes"]; scopes: PrefixScope[] } {
  const appPrefixes: HttpBoundaries["appPrefixes"] = [];
  const scopes: PrefixScope[] = [];

  for (const source of sources) {
    const filePath = source.getFilePath().slice(1);
    let globalPrefix: string | null = null;
    let versionType: HttpBoundaries["appPrefixes"][number]["versionType"] = null;
    let defaultVersion: string | null = null;
    const excludedPaths = new Set<string>();
    const citations: Citation[] = [];

    for (const call of source.getDescendantsOfKind(ts.SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (!Node.isPropertyAccessExpression(callee)) continue;
      const methodName = callee.getName();

      if (methodName === "setGlobalPrefix") {
        const prefix = expressionText(call.getArguments()[0]);
        if (prefix) {
          globalPrefix = prefix;
          citations.push(callSegmentLocation(filePath, call));
        }
        const optionsArg = unwrapExpression(call.getArguments()[1]);
        if (optionsArg && Node.isObjectLiteralExpression(optionsArg)) {
          const excludeExpr = unwrapExpression(objectPropertyExpression(optionsArg, "exclude"));
          if (excludeExpr && Node.isArrayLiteralExpression(excludeExpr)) {
            for (const element of excludeExpr.getElements()) {
              const rawExclude = expressionText(element);
              if (!rawExclude) continue;
              const cleaned = normalizeUrlPart(rawExclude.replace(/\{\/\*[^}]*\}\/?$/g, "").replace(/\/\*$/g, ""));
              if (cleaned) excludedPaths.add(cleaned);
            }
          }
        }
      } else if (methodName === "enableVersioning") {
        const optionsArg = unwrapExpression(call.getArguments()[0]);
        citations.push(callSegmentLocation(filePath, call));
        if (optionsArg && Node.isObjectLiteralExpression(optionsArg)) {
          const typeText = objectPropertyExpression(optionsArg, "type")?.getText() ?? "";
          if (typeText.includes("URI")) versionType = "URI";
          else if (typeText.includes("HEADER")) versionType = "HEADER";
          else if (typeText.includes("MEDIA_TYPE")) versionType = "MEDIA_TYPE";
          else if (typeText.includes("CUSTOM")) versionType = "CUSTOM";
          const dvExpr = unwrapExpression(objectPropertyExpression(optionsArg, "defaultVersion"));
          defaultVersion = dvExpr ? expressionText(dvExpr) : null;
        }
      }
    }

    if (citations.length === 0) continue;
    const directory = nearestPackageDir(filePath, packageDirs);
    const mergedCitation: Citation = {
      path: filePath,
      startLine: Math.min(...citations.map((item) => item.startLine)),
      endLine: Math.max(...citations.map((item) => item.endLine)),
    };
    appPrefixes.push({
      source: mergedCitation,
      framework: "nestjs",
      directory,
      globalPrefix,
      versionType,
      defaultVersion,
    });
    scopes.push({ directory, globalPrefix, versionType, defaultVersion, excludedPaths });
  }

  return { appPrefixes, scopes };
}

function nestPrefixExcluded(controllerPath: string, excludedPaths: Set<string>): boolean {
  const normalized = normalizeUrlPart(controllerPath);
  if (!normalized) return false;
  for (const entry of excludedPaths) {
    if (normalized === entry || normalized.startsWith(`${entry}/`)) return true;
  }
  return false;
}

function readDecoratorVersion(decorators: Decorator[]): string | null | undefined {
  for (const dec of decorators) {
    if (dec.getName() !== "Version") continue;
    const arg = dec.getArguments()[0];
    if (!arg) continue;
    if (arg.getText().includes("VERSION_NEUTRAL")) return "VERSION_NEUTRAL";
    const literal = expressionText(arg);
    if (literal) return literal;
  }
  return undefined;
}

function readControllerMeta(cls: ClassDeclaration): { paths: string[]; version?: string | null } | undefined {
  for (const dec of cls.getDecorators()) {
    if (dec.getName() !== "Controller") continue;
    const arg = unwrapExpression(dec.getArguments()[0]);
    if (!arg) return { paths: [""] };
    if (Node.isObjectLiteralExpression(arg)) {
      const pathVal = objectPropertyString(arg, "path") ?? "";
      const versionExpr = objectPropertyExpression(arg, "version");
      const version = versionExpr?.getText().includes("VERSION_NEUTRAL")
        ? "VERSION_NEUTRAL"
        : expressionText(versionExpr) ?? undefined;
      return { paths: [pathVal], version };
    }
    if (Node.isArrayLiteralExpression(arg)) {
      const list = arg.getElements().map((el) => expressionText(el)).filter((v): v is string => v !== null);
      return { paths: list.length ? list : [""] };
    }
    const single = expressionText(arg);
    return { paths: [single ?? ""] };
  }
  return undefined;
}

function extractNestRoutes(sources: SourceFile[], scopes: PrefixScope[]): HttpBoundaries["routes"] {
  const routes: HttpBoundaries["routes"] = [];
  const scopeFor = (filePath: string): PrefixScope | undefined => {
    let matched: PrefixScope | undefined;
    for (const scope of scopes) {
      if (scope.directory === "." || filePath.startsWith(`${scope.directory}/`)) {
        if (!matched || scope.directory.length > matched.directory.length) matched = scope;
      }
    }
    return matched;
  };

  for (const source of sources) {
    const filePath = source.getFilePath().slice(1);
    const scope = scopeFor(filePath);
    for (const cls of source.getClasses()) {
      const controller = readControllerMeta(cls);
      if (!controller) continue;
      const classVersion = readDecoratorVersion(cls.getDecorators()) ?? controller.version;

      for (const method of cls.getMethods()) {
        const decorators = method.getDecorators();
        const methodVersion = readDecoratorVersion(decorators) ?? classVersion ?? scope?.defaultVersion ?? null;
        for (const dec of decorators) {
          const httpMethod = NEST_DECORATORS.get(dec.getName());
          if (!httpMethod) continue;

          const methodArg = dec.getArguments()[0];
          const methodPath = methodArg ? expressionText(methodArg) : "";
          if (methodArg && methodPath === null) continue;

          for (const ctrlPath of controller.paths) {
            const localPath = joinEndpointPath(ctrlPath, methodPath);
            const excluded = scope ? nestPrefixExcluded(ctrlPath, scope.excludedPaths) : false;
            const prefix = !excluded && scope?.globalPrefix ? scope.globalPrefix : null;
            const versionSegment = scope?.versionType === "URI" && methodVersion && methodVersion !== "VERSION_NEUTRAL"
              ? `v${methodVersion.replace(/^v/i, "")}`
              : null;
            const mountPrefix = prefix || versionSegment ? joinEndpointPath(prefix, versionSegment) : null;
            const fullPathHint = joinEndpointPath(mountPrefix, localPath);
            const bodyStart = method.getBody()?.getStartLineNumber();
            const endLine = Math.max(dec.getEndLineNumber(), bodyStart ?? method.getEndLineNumber());
            routes.push({
              source: { path: filePath, startLine: dec.getStartLineNumber(), endLine },
              framework: "nestjs",
              method: httpMethod,
              localPath,
              mountPrefix,
              fullPathHint,
            });
          }
        }
      }
    }
  }
  return routes;
}

type RouterFramework = "elysia" | "express" | "fastify" | "hono";

interface RouterChainOrigin {
  framework: RouterFramework;
  prefix: string | null;
}

function readRouterConstructor(node: Expression, localRouters: Map<string, RouterChainOrigin>): RouterChainOrigin | undefined {
  const expr = unwrapExpression(node);
  if (!expr) return undefined;

  if (Node.isIdentifier(expr)) return localRouters.get(expr.getText());
  if (Node.isNewExpression(expr)) {
    const name = expr.getExpression().getText();
    if (name === "Elysia") {
      const arg = unwrapExpression(expr.getArguments()[0]);
      const prefix = arg && Node.isObjectLiteralExpression(arg) ? objectPropertyString(arg, "prefix") : null;
      return { framework: "elysia", prefix };
    }
    if (name === "Hono") return { framework: "hono", prefix: null };
    return undefined;
  }

  if (Node.isCallExpression(expr)) {
    const callee = expr.getExpression();
    if (Node.isIdentifier(callee)) {
      const name = callee.getText();
      if (name === "Router" || name === "express") return { framework: "express", prefix: null };
      if (name === "fastify" || name === "Fastify") return { framework: "fastify", prefix: null };
      return undefined;
    }
    if (Node.isPropertyAccessExpression(callee)) {
      const method = callee.getName();
      if (callee.getText() === "express.Router") return { framework: "express", prefix: null };
      const parentOrigin = readRouterConstructor(callee.getExpression(), localRouters);
      if (!parentOrigin) return undefined;
      if (method === "basePath" || method === "prefix") {
        const extra = expressionText(expr.getArguments()[0]);
        return {
          framework: parentOrigin.framework,
          prefix: extra ? joinEndpointPath(parentOrigin.prefix, extra) : parentOrigin.prefix,
        };
      }
      return parentOrigin;
    }
  }
  return undefined;
}

function extractChainRouterRoutes(
  sources: SourceFile[],
  imports: Evidence["imports"],
  packageDirs: string[],
): {
  routes: HttpBoundaries["routes"];
  appPrefixes: HttpBoundaries["appPrefixes"];
  matchedRouteCalls: Set<CallExpression>;
} {
  const routes: HttpBoundaries["routes"] = [];
  const appPrefixes: HttpBoundaries["appPrefixes"] = [];
  const matchedRouteCalls = new Set<CallExpression>();
  const importTargetByLine = new Map<string, string>();

  for (const edge of imports) {
    if (edge.target) importTargetByLine.set(`${edge.source.path}:${edge.source.startLine}`, edge.target);
  }

  const mountPrefixesByFile = new Map<string, Set<string>>();

  for (const source of sources) {
    const filePath = source.getFilePath().slice(1);
    const localRouters = new Map<string, RouterChainOrigin>();
    const importedRouters = new Map<string, string>();

    for (const decl of source.getImportDeclarations()) {
      const target = importTargetByLine.get(`${filePath}:${decl.getStartLineNumber()}`);
      if (!target) continue;
      const defaultIdent = decl.getDefaultImport()?.getText();
      if (defaultIdent) importedRouters.set(defaultIdent, target);
      for (const named of decl.getNamedImports()) {
        const localName = (named.getAliasNode() ?? named.getNameNode()).getText();
        importedRouters.set(localName, target);
      }
    }

    for (const varDecl of source.getDescendantsOfKind(ts.SyntaxKind.VariableDeclaration)) {
      const origin = readRouterConstructor(varDecl.getInitializer()!, localRouters);
      if (origin) localRouters.set(varDecl.getName(), origin);
    }

    for (const call of source.getDescendantsOfKind(ts.SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (!Node.isPropertyAccessExpression(callee)) continue;
      const methodName = callee.getName();
      const origin = readRouterConstructor(callee.getExpression(), localRouters);
      if (!origin) continue;

      if (methodName === "use") {
        const args = call.getArguments();
        const firstArg = expressionText(args[0]);
        if (firstArg && args.length >= 2) {
          for (const targetArg of args.slice(1)) {
            const unwrapped = unwrapExpression(targetArg);
            const ident = unwrapped && Node.isIdentifier(unwrapped)
              ? unwrapped.getText()
              : unwrapped && Node.isCallExpression(unwrapped) && Node.isIdentifier(unwrapped.getExpression())
                ? unwrapped.getExpression().getText()
                : undefined;
            const targetFile = ident ? importedRouters.get(ident) : undefined;
            if (targetFile) {
              const set = mountPrefixesByFile.get(targetFile) ?? new Set<string>();
              set.add(firstArg);
              mountPrefixesByFile.set(targetFile, set);
            }
          }
          appPrefixes.push({
            source: callSegmentLocation(filePath, call),
            framework: origin.framework,
            directory: nearestPackageDir(filePath, packageDirs),
            globalPrefix: firstArg,
            versionType: null,
            defaultVersion: null,
          });
        }
        continue;
      }

      const httpMethod = ROUTE_METHODS.get(methodName.toLowerCase());
      if (!httpMethod || call.getArguments().length < 2) continue;
      const rawLocal = expressionText(call.getArguments()[0]);
      if (rawLocal === null) continue;

      matchedRouteCalls.add(call);
      const localPath = joinEndpointPath(rawLocal);
      const mountPrefix = origin.prefix ? joinEndpointPath(origin.prefix) : null;
      routes.push({
        source: callSegmentLocation(filePath, call),
        framework: origin.framework,
        method: httpMethod,
        localPath,
        mountPrefix,
        fullPathHint: joinEndpointPath(mountPrefix, localPath),
      });
    }
  }

  for (const route of routes) {
    if (route.mountPrefix !== null) continue;
    const mounted = mountPrefixesByFile.get(route.source.path);
    if (mounted?.size === 1) {
      const prefix = joinEndpointPath([...mounted][0]);
      route.mountPrefix = prefix;
      route.fullPathHint = joinEndpointPath(prefix, route.localPath);
    }
  }

  return { routes, appPrefixes, matchedRouteCalls };
}

function extractNextAppRoutes(sources: SourceFile[]): HttpBoundaries["routes"] {
  const routes: HttpBoundaries["routes"] = [];
  for (const source of sources) {
    const filePath = source.getFilePath().slice(1);
    const match = filePath.match(NEXT_ROUTE_FILE);
    if (!match) continue;
    const rawSegments = (match[1] ?? "").split("/").filter((seg) => seg && !(seg.startsWith("(") && seg.endsWith(")")));
    const localPath = joinEndpointPath(...rawSegments);

    for (const [name, declarations] of source.getExportedDeclarations()) {
      if (!NEXT_ROUTE_EXPORTS.has(name as HttpBoundaries["routes"][number]["method"])) continue;
      const decl = declarations[0];
      if (!decl) continue;
      routes.push({
        source: location(filePath, decl),
        framework: "next-app-router",
        method: name as HttpBoundaries["routes"][number]["method"],
        localPath,
        mountPrefix: null,
        fullPathHint: localPath,
      });
    }
  }
  return routes;
}

function extractClientCalls(
  sources: SourceFile[],
  imports: Evidence["imports"],
  matchedRouteCalls: Set<CallExpression>,
): { clientBaseUrls: HttpBoundaries["clientBaseUrls"]; clientRequests: HttpBoundaries["clientRequests"] } {
  const clientBaseUrls: HttpBoundaries["clientBaseUrls"] = [];
  const clientRequests: HttpBoundaries["clientRequests"] = [];
  const baseUrlByFileVar = new Map<string, Map<string, string>>();
  const importTargetByLine = new Map<string, string>();
  for (const edge of imports) {
    if (edge.target) importTargetByLine.set(`${edge.source.path}:${edge.source.startLine}`, edge.target);
  }

  for (const source of sources) {
    const filePath = source.getFilePath().slice(1);
    for (const decl of source.getVariableDeclarations()) {
      const init = unwrapExpression(decl.getInitializer());
      if (!init || !Node.isCallExpression(init)) continue;
      if (init.getExpression().getText() !== "axios.create") continue;
      const cfg = unwrapExpression(init.getArguments()[0]);
      if (!cfg || !Node.isObjectLiteralExpression(cfg)) continue;
      const baseUrl = objectPropertyString(cfg, "baseURL");
      if (!baseUrl) continue;
      const clientName = decl.getName();
      clientBaseUrls.push({
        source: location(filePath, decl),
        clientName,
        baseUrl,
      });
      const fileMap = baseUrlByFileVar.get(filePath) ?? new Map<string, string>();
      fileMap.set(clientName, baseUrl);
      baseUrlByFileVar.set(filePath, fileMap);
    }
  }

  for (const source of sources) {
    const filePath = source.getFilePath().slice(1);
    const localBaseUrls = new Map<string, string>(baseUrlByFileVar.get(filePath) ?? []);
    let importsHttpLib = false;

    for (const decl of source.getImportDeclarations()) {
      const spec = decl.getModuleSpecifierValue();
      if (spec === "axios" || spec === "ky" || spec === "@angular/common/http" || spec === "@nestjs/axios") {
        importsHttpLib = true;
      }
      const target = importTargetByLine.get(`${filePath}:${decl.getStartLineNumber()}`);
      if (!target) continue;
      const exported = baseUrlByFileVar.get(target);
      if (!exported) continue;
      const defaultImport = decl.getDefaultImport()?.getText();
      if (defaultImport && exported.size === 1) {
        localBaseUrls.set(defaultImport, [...exported.values()][0]);
      }
      for (const named of decl.getNamedImports()) {
        const exportedName = named.getNameNode().getText();
        const localName = (named.getAliasNode() ?? named.getNameNode()).getText();
        const hit = exported.get(exportedName);
        if (hit) localBaseUrls.set(localName, hit);
      }
    }

    for (const call of source.getDescendantsOfKind(ts.SyntaxKind.CallExpression)) {
      if (matchedRouteCalls.has(call)) continue;
      const callee = call.getExpression();

      if (Node.isIdentifier(callee) && callee.getText() === "fetch") {
        const rawPath = expressionText(call.getArguments()[0]);
        if (!rawPath || !looksLikeHttpPath(rawPath)) continue;
        const init = unwrapExpression(call.getArguments()[1]);
        let method: HttpBoundaries["clientRequests"][number]["method"] = init ? "REQUEST" : "GET";
        if (init && Node.isObjectLiteralExpression(init)) {
          const explicit = objectPropertyString(init, "method")?.toUpperCase();
          if (!objectPropertyExpression(init, "method")) method = "GET";
          else if (explicit && ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"].includes(explicit)) {
            method = explicit as HttpBoundaries["clientRequests"][number]["method"];
          }
        }
        clientRequests.push({
          source: location(filePath, call),
          client: "fetch",
          method,
          rawPath,
          baseUrlHint: null,
          resolvedPathHint: rawPath,
        });
        continue;
      }

      if (!Node.isPropertyAccessExpression(callee)) continue;
      const rawMethod = callee.getName().toLowerCase();
      const method = CLIENT_METHODS.get(rawMethod);
      if (!method) continue;

      const receiverText = callee.getExpression().getText();
      const baseReceiver = receiverText.replace(/^this\./, "");
      if (NON_HTTP_RECEIVERS.has(baseReceiver)) continue;

      const boundBaseUrl = localBaseUrls.get(receiverText) ?? localBaseUrls.get(baseReceiver) ?? null;
      const confirmedClientName = /^(?:axios|http|httpClient|httpService|apiClient)$/.test(baseReceiver) ||
        boundBaseUrl !== null;
      const namedApiOrClient = /^(?:api|client)$/.test(baseReceiver);
      if (!confirmedClientName && !namedApiOrClient) continue;

      const args = call.getArguments();
      if ((rawMethod === "get" || rawMethod === "delete") && args[1]) {
        const second = unwrapExpression(args[1]);
        if (second && (Node.isArrowFunction(second) || Node.isFunctionExpression(second))) continue;
      }

      let resolvedMethod = method;
      let rawPath: string | null = null;
      if (method === "REQUEST") {
        const cfg = unwrapExpression(args[0]);
        if (!cfg || !Node.isObjectLiteralExpression(cfg)) continue;
        rawPath = objectPropertyString(cfg, "url");
        const explicit = objectPropertyString(cfg, "method")?.toUpperCase();
        if (explicit && ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"].includes(explicit)) {
          resolvedMethod = explicit as HttpBoundaries["clientRequests"][number]["method"];
        }
      } else {
        rawPath = expressionText(args[0]);
      }

      if (!rawPath) continue;
      if (!boundBaseUrl && !importsHttpLib && !looksLikeHttpPath(rawPath)) continue;

      clientRequests.push({
        source: callSegmentLocation(filePath, call),
        client: receiverText,
        method: resolvedMethod,
        rawPath,
        baseUrlHint: boundBaseUrl,
        resolvedPathHint: !rawPath.startsWith("${") && (boundBaseUrl || looksLikeHttpPath(rawPath))
          ? joinClientUrl(boundBaseUrl, rawPath)
          : null,
      });
    }
  }

  return { clientBaseUrls, clientRequests };
}

/** Extract static proxy/rewrite, backend route, and client HTTP call hints from indexed files. */
export function extractHttpBoundaries(input: {
  project: Project;
  sourcePaths: Iterable<string>;
  tests: Set<string>;
  boundaryConfigs: Map<string, string>;
  packageDirectories: string[];
  imports: Evidence["imports"];
}): HttpBoundaries {
  const proxies: HttpBoundaries["proxies"] = [];
  for (const [filePath, contents] of [...input.boundaryConfigs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const name = posix.basename(filePath);
    if (name === "proxy.conf.json") {
      proxies.push(...extractProxyConfigFile(input.project, filePath, contents));
    } else if (/^next\.config\./i.test(name)) {
      proxies.push(...extractJsConfigProxies(input.project, filePath, contents, "next"));
    } else if (/^vite\.config\./i.test(name)) {
      proxies.push(...extractJsConfigProxies(input.project, filePath, contents, "vite"));
    }
  }

  const productionSources = [...input.sourcePaths]
    .filter((filePath) => !input.tests.has(filePath))
    .map((filePath) => input.project.getSourceFileOrThrow(`/${filePath}`));

  const { appPrefixes: nestPrefixes, scopes } = parseNestAppPrefixes(productionSources, input.packageDirectories);
  const nestRoutes = extractNestRoutes(productionSources, scopes);
  const { routes: chainRoutes, appPrefixes: mountPrefixes, matchedRouteCalls } =
    extractChainRouterRoutes(productionSources, input.imports, input.packageDirectories);
  const nextRoutes = extractNextAppRoutes(productionSources);
  const { clientBaseUrls, clientRequests } =
    extractClientCalls(productionSources, input.imports, matchedRouteCalls);

  return {
    proxies,
    appPrefixes: [...nestPrefixes, ...mountPrefixes],
    routes: [...nestRoutes, ...chainRoutes, ...nextRoutes],
    clientBaseUrls,
    clientRequests,
  };
}
