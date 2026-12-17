import { Node, Project, ts } from "ts-morph";
import { extractHttpBoundaries } from "./extract-boundaries.js";
import { createAliasResolver, createVirtualModuleHost } from "./resolve-alias.js";
import type { Citation, Evidence, HttpBoundaries } from "./schema.js";

function location(path: string, node: Node): Citation {
  return { path, startLine: node.getStartLineNumber(), endLine: node.getEndLineNumber() };
}

export interface BoundaryExtractionInput {
  boundaryConfigs: Map<string, string>;
  packageDirectories: string[];
}

export interface IncrementalStructureCache {
  cachedPaths: Set<string>;
  hubPaths: Set<string>;
  imports: Evidence["imports"];
  declarations: Evidence["declarations"];
  httpBoundaries?: HttpBoundaries;
}

function mergeBySourceOrder<T extends { source: Citation }>(
  cached: T[],
  fresh: T[],
  cachedPaths: Set<string>,
  order: Map<string, number>,
): T[] {
  const combined = [
    ...cached.filter((item) => cachedPaths.has(item.source.path)),
    ...fresh,
  ];
  return combined.sort((a, b) => (order.get(a.source.path) ?? 0) - (order.get(b.source.path) ?? 0));
}

function routeBucket(framework: HttpBoundaries["routes"][number]["framework"]): number {
  if (framework === "nestjs") return 0;
  if (framework === "next-app-router") return 2;
  return 1;
}

function mergeRoutes(
  cached: HttpBoundaries["routes"],
  fresh: HttpBoundaries["routes"],
  cachedPaths: Set<string>,
  order: Map<string, number>,
): HttpBoundaries["routes"] {
  const combined = [
    ...cached.filter((item) => cachedPaths.has(item.source.path)),
    ...fresh,
  ];
  return combined.sort((a, b) => {
    const bucketDiff = routeBucket(a.framework) - routeBucket(b.framework);
    if (bucketDiff !== 0) return bucketDiff;
    return (order.get(a.source.path) ?? 0) - (order.get(b.source.path) ?? 0);
  });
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
  const compilerOptions: ts.CompilerOptions = {
    allowJs: true,
    checkJs: false,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noLib: true,
  };
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions,
  });
  const cachedPaths = incremental?.cachedPaths ?? new Set<string>();
  const activePaths = [...sources.keys()].filter((path) => !cachedPaths.has(path));
  const sourceOrder = new Map([...sources.keys()].map((path, index) => [path, index]));

  const fileSystem = project.getFileSystem();
  for (const [path, contents] of sources) {
    fileSystem.writeFileSync(`/${path}`, contents);
  }
  for (const path of activePaths) {
    project.addSourceFileAtPath(`/${path}`);
  }
  const host = createVirtualModuleHost(fileSystem);
  const resolutionCache = ts.createModuleResolutionCache("/", (name) => name, compilerOptions);
  const aliasResolverFor = activePaths.length ? createAliasResolver(fileSystem, configs) : undefined;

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
    return candidate && sources.has(candidate) ? candidate : null;
  };

  const freshImports: Evidence["imports"] = [];
  const freshDeclarations: Evidence["declarations"] = [];
  for (const path of activePaths) {
    const source = project.getSourceFileOrThrow(`/${path}`);
    const resolveAlias = aliasResolverFor!(`/${path}`, tests.has(path));
    for (const node of source.getImportDeclarations()) {
      const specifier = node.getModuleSpecifierValue();
      freshImports.push({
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
      freshImports.push({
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
        if (name) freshDeclarations.push({ kind, name, source: location(path, node) });
      }
    }
  }

  const imports = incremental
    ? mergeBySourceOrder(incremental.imports, freshImports, cachedPaths, sourceOrder)
    : freshImports;
  const declarations = incremental
    ? mergeBySourceOrder(incremental.declarations, freshDeclarations, cachedPaths, sourceOrder)
    : freshDeclarations;

  if (!boundaryInput) return { imports, declarations };

  const partialBoundaries = extractHttpBoundaries({
    project,
    sourcePaths: activePaths,
    tests,
    boundaryConfigs: boundaryInput.boundaryConfigs,
    packageDirectories: boundaryInput.packageDirectories,
    imports: freshImports,
  });

  // If a non-hub incremental file newly defines a global prefix, mount, or axios baseURL, fall back to full extraction.
  if (incremental?.httpBoundaries && activePaths.length > 0 && (
    partialBoundaries.appPrefixes.some((item) => !incremental.hubPaths.has(item.source.path)) ||
    partialBoundaries.clientBaseUrls.some((item) => !incremental.hubPaths.has(item.source.path))
  )) {
    return extractStructure(sources, configs, tests, boundaryInput);
  }

  const httpBoundaries: HttpBoundaries = incremental?.httpBoundaries
    ? {
        proxies: partialBoundaries.proxies,
        appPrefixes: [
          ...incremental.httpBoundaries.appPrefixes.filter((item) =>
            item.framework === "nestjs" && cachedPaths.has(item.source.path)),
          ...partialBoundaries.appPrefixes.filter((item) => item.framework === "nestjs"),
          ...incremental.httpBoundaries.appPrefixes.filter((item) =>
            item.framework !== "nestjs" && cachedPaths.has(item.source.path)),
          ...partialBoundaries.appPrefixes.filter((item) => item.framework !== "nestjs"),
        ],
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
