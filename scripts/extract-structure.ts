import { Node, Project, ts } from "ts-morph";
import { extractHttpBoundaries } from "./extract-boundaries.js";
import { extractGoStructure } from "./extract-go.js";
import { extractPythonStructure } from "./extract-python.js";
import { createAliasResolver, createVirtualModuleHost } from "./resolve-alias.js";
import type { Citation, Evidence, HttpBoundaries } from "./schema.js";

const PY_SOURCE_FILE = /\.(?:py|pyi)$/i;
const GO_SOURCE_FILE = /\.go$/i;

function isPythonFile(filePath: string): boolean {
  return PY_SOURCE_FILE.test(filePath);
}

function isGoFile(filePath: string): boolean {
  return GO_SOURCE_FILE.test(filePath);
}

function location(path: string, node: Node): Citation {
  return { path, startLine: node.getStartLineNumber(), endLine: node.getEndLineNumber() };
}

export interface BoundaryExtractionInput {
  boundaryConfigs: Map<string, string>;
  packageDirectories: string[];
  manifests?: Map<string, string>;
}

export interface IncrementalStructureCache {
  cachedPaths: Set<string>;
  hubPaths: Set<string>;
  imports: Evidence["imports"];
  declarations: Evidence["declarations"];
  httpBoundaries?: HttpBoundaries;
}

function sortBySourceOrder<T extends { source: Citation }>(items: T[], order: Map<string, number>): T[] {
  return [...items].sort((a, b) => (order.get(a.source.path) ?? 0) - (order.get(b.source.path) ?? 0));
}

function mergeBySourceOrder<T extends { source: Citation }>(
  cached: T[],
  fresh: T[],
  cachedPaths: Set<string>,
  order: Map<string, number>,
): T[] {
  return sortBySourceOrder([
    ...cached.filter((item) => cachedPaths.has(item.source.path)),
    ...fresh,
  ], order);
}

function prefixBucket(framework: HttpBoundaries["appPrefixes"][number]["framework"]): number {
  return framework === "nestjs" ? 0 : 1;
}

function sortAppPrefixes(
  items: HttpBoundaries["appPrefixes"],
  order: Map<string, number>,
): HttpBoundaries["appPrefixes"] {
  return [...items].sort((a, b) => {
    const bucketDiff = prefixBucket(a.framework) - prefixBucket(b.framework);
    if (bucketDiff !== 0) return bucketDiff;
    return (order.get(a.source.path) ?? 0) - (order.get(b.source.path) ?? 0);
  });
}

function routeBucket(framework: HttpBoundaries["routes"][number]["framework"]): number {
  if (framework === "nestjs") return 0;
  if (framework === "next-app-router") return 2;
  return 1;
}

function sortRoutes(
  items: HttpBoundaries["routes"],
  order: Map<string, number>,
): HttpBoundaries["routes"] {
  return [...items].sort((a, b) => {
    const bucketDiff = routeBucket(a.framework) - routeBucket(b.framework);
    if (bucketDiff !== 0) return bucketDiff;
    return (order.get(a.source.path) ?? 0) - (order.get(b.source.path) ?? 0);
  });
}

function mergeRoutes(
  cached: HttpBoundaries["routes"],
  fresh: HttpBoundaries["routes"],
  cachedPaths: Set<string>,
  order: Map<string, number>,
): HttpBoundaries["routes"] {
  return sortRoutes([
    ...cached.filter((item) => cachedPaths.has(item.source.path)),
    ...fresh,
  ], order);
}

export function extractStructure(
  sources: Map<string, string>,
  configs: Map<string, string>,
  tests: Set<string>,
  boundaryInput: BoundaryExtractionInput,
  incremental?: IncrementalStructureCache,
): { imports: Evidence["imports"]; declarations: Evidence["declarations"]; httpBoundaries: HttpBoundaries };
export function extractStructure(
  sources: Map<string, string>,
  configs: Map<string, string>,
  tests: Set<string>,
  boundaryInput?: undefined,
  incremental?: IncrementalStructureCache,
): { imports: Evidence["imports"]; declarations: Evidence["declarations"] };
/** Index TypeScript and JavaScript source text selected by the repository collector. */
export function extractStructure(
  sources: Map<string, string>,
  configs: Map<string, string>,
  tests: Set<string>,
  boundaryInput?: BoundaryExtractionInput,
  incremental?: IncrementalStructureCache,
) {
  const cachedPaths = incremental?.cachedPaths ?? new Set<string>();
  const sourceOrder = new Map([...sources.keys()].map((path, index) => [path, index]));
  const tsSources = new Map<string, string>();
  const pySources = new Map<string, string>();
  const goSources = new Map<string, string>();
  for (const [path, contents] of sources) {
    if (isPythonFile(path)) pySources.set(path, contents);
    else if (isGoFile(path)) goSources.set(path, contents);
    else tsSources.set(path, contents);
  }

  const tsActivePaths = [...tsSources.keys()].filter((path) => !cachedPaths.has(path));
  const pyActivePaths = [...pySources.keys()].filter((path) => !cachedPaths.has(path));
  const goActivePaths = [...goSources.keys()].filter((path) => !cachedPaths.has(path));
  const needsTsProject = tsActivePaths.length > 0 || (boundaryInput?.boundaryConfigs.size ?? 0) > 0;

  let project: Project | undefined;
  const freshTsImports: Evidence["imports"] = [];
  const freshTsDeclarations: Evidence["declarations"] = [];

  if (needsTsProject) {
    const compilerOptions: ts.CompilerOptions = {
      allowJs: true,
      checkJs: false,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      noLib: true,
    };
    project = new Project({
      useInMemoryFileSystem: true,
      compilerOptions,
    });

    const fileSystem = project.getFileSystem();
    for (const [path, contents] of tsSources) {
      fileSystem.writeFileSync(`/${path}`, contents);
    }
    for (const path of tsActivePaths) {
      project.addSourceFileAtPath(`/${path}`);
    }
    const host = createVirtualModuleHost(fileSystem);
    const resolutionCache = ts.createModuleResolutionCache("/", (name) => name, compilerOptions);
    const aliasResolverFor = tsActivePaths.length ? createAliasResolver(fileSystem, configs) : undefined;

    const resolveImport = (
      filePath: string,
      specifier: string,
      resolveAlias: (value: string) => string | undefined,
      resolvedFromNode?: string,
    ): string | null => {
      const isRelative = specifier.startsWith("./") || specifier.startsWith("../");
      const candidate = isRelative
        ? resolvedFromNode ?? ts.resolveModuleName(specifier, `/${filePath}`, compilerOptions, host, resolutionCache)
          .resolvedModule?.resolvedFileName.slice(1)
        : resolveAlias(specifier);
      return candidate && tsSources.has(candidate) ? candidate : null;
    };

    for (const path of tsActivePaths) {
      const source = project.getSourceFileOrThrow(`/${path}`);
      const resolveAlias = aliasResolverFor!(`/${path}`, tests.has(path));
      for (const node of source.getImportDeclarations()) {
        const specifier = node.getModuleSpecifierValue();
        freshTsImports.push({
          source: location(path, node),
          specifier,
          target: resolveImport(
            path,
            specifier,
            resolveAlias,
            node.getModuleSpecifierSourceFile()?.getFilePath().slice(1),
          ),
          typeOnly: node.isTypeOnly(),
        });
      }
      for (const call of source.getDescendantsOfKind(ts.SyntaxKind.CallExpression)) {
        const callee = call.getExpression();
        if (!Node.isIdentifier(callee) || callee.getText() !== "require") continue;
        const args = call.getArguments();
        if (args.length !== 1) continue;
        const arg = args[0];
        if (!Node.isStringLiteral(arg) && !Node.isNoSubstitutionTemplateLiteral(arg)) continue;
        const specifier = arg.getLiteralValue();
        freshTsImports.push({
          source: location(path, call),
          specifier,
          target: resolveImport(path, specifier, resolveAlias),
          typeOnly: false,
        });
      }

      const groups = [
        ["function", source.getFunctions()],
        ["class", source.getClasses()],
        ["interface", source.getInterfaces()],
        ["type", source.getTypeAliases()],
      ] as const;
      for (const [kind, nodes] of groups) {
        for (const node of nodes) {
          const name = node.getName();
          if (name) freshTsDeclarations.push({ kind, name, source: location(path, node) });
        }
      }
    }
  }

  const pyResult = pyActivePaths.length > 0
    ? extractPythonStructure({
        sources: pySources,
        tests,
        packageDirectories: boundaryInput?.packageDirectories ?? [],
        manifests: boundaryInput?.manifests,
        activePaths: new Set(pyActivePaths),
      })
    : { imports: [], declarations: [], appPrefixes: [], routes: [] };

  const goResult = goActivePaths.length > 0
    ? extractGoStructure({
        sources: goSources,
        tests,
        packageDirectories: boundaryInput?.packageDirectories ?? [],
        manifests: boundaryInput?.manifests,
        activePaths: new Set(goActivePaths),
      })
    : { imports: [], declarations: [], appPrefixes: [], routes: [] };

  const freshImports = sortBySourceOrder(
    [...freshTsImports, ...pyResult.imports, ...goResult.imports],
    sourceOrder,
  );
  const freshDeclarations = sortBySourceOrder(
    [...freshTsDeclarations, ...pyResult.declarations, ...goResult.declarations],
    sourceOrder,
  );

  const imports = incremental
    ? mergeBySourceOrder(incremental.imports, freshImports, cachedPaths, sourceOrder)
    : freshImports;
  const declarations = incremental
    ? mergeBySourceOrder(incremental.declarations, freshDeclarations, cachedPaths, sourceOrder)
    : freshDeclarations;

  if (!boundaryInput) return { imports, declarations };

  const tsBoundaries = project
    ? extractHttpBoundaries({
        project,
        sourcePaths: tsActivePaths,
        tests,
        boundaryConfigs: boundaryInput.boundaryConfigs,
        packageDirectories: boundaryInput.packageDirectories,
        imports: freshTsImports,
      })
    : {
        proxies: [],
        appPrefixes: [],
        routes: [],
        clientBaseUrls: [],
        clientRequests: [],
      };

  const partialBoundaries: HttpBoundaries = {
    proxies: tsBoundaries.proxies,
    appPrefixes: sortAppPrefixes(
      [...tsBoundaries.appPrefixes, ...pyResult.appPrefixes, ...goResult.appPrefixes],
      sourceOrder,
    ),
    routes: sortRoutes(
      [...tsBoundaries.routes, ...pyResult.routes, ...goResult.routes],
      sourceOrder,
    ),
    clientBaseUrls: tsBoundaries.clientBaseUrls,
    clientRequests: tsBoundaries.clientRequests,
  };

  // If a non-hub incremental file newly defines a global prefix, mount, or axios baseURL, fall back to full extraction.
  if (incremental?.httpBoundaries && (tsActivePaths.length + pyActivePaths.length + goActivePaths.length) > 0 && (
    partialBoundaries.appPrefixes.some((item) => !incremental.hubPaths.has(item.source.path)) ||
    partialBoundaries.clientBaseUrls.some((item) => !incremental.hubPaths.has(item.source.path))
  )) {
    return extractStructure(sources, configs, tests, boundaryInput);
  }

  const httpBoundaries: HttpBoundaries = incremental?.httpBoundaries
    ? {
        proxies: partialBoundaries.proxies,
        appPrefixes: sortAppPrefixes([
          ...incremental.httpBoundaries.appPrefixes.filter((item) => cachedPaths.has(item.source.path)),
          ...partialBoundaries.appPrefixes,
        ], sourceOrder),
        routes: mergeRoutes(incremental.httpBoundaries.routes, partialBoundaries.routes, cachedPaths, sourceOrder),
        clientBaseUrls: mergeBySourceOrder(
          incremental.httpBoundaries.clientBaseUrls,
          partialBoundaries.clientBaseUrls,
          cachedPaths,
          sourceOrder,
        ),
        clientRequests: mergeBySourceOrder(
          incremental.httpBoundaries.clientRequests,
          partialBoundaries.clientRequests,
          cachedPaths,
          sourceOrder,
        ),
      }
    : partialBoundaries;

  return { imports, declarations, httpBoundaries };
}
