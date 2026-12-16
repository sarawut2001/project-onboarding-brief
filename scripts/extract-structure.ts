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

export function extractStructure(
  sources: Map<string, string>,
  configs: Map<string, string>,
  tests: Set<string>,
  boundaryInput: BoundaryExtractionInput,
): { imports: Evidence["imports"]; declarations: Evidence["declarations"]; httpBoundaries: HttpBoundaries };
export function extractStructure(
  sources: Map<string, string>,
  configs: Map<string, string>,
  tests: Set<string>,
): { imports: Evidence["imports"]; declarations: Evidence["declarations"] };
/** Index TypeScript and JavaScript source text selected by the repository collector. */
export function extractStructure(
  sources: Map<string, string>,
  configs: Map<string, string>,
  tests: Set<string>,
  boundaryInput?: BoundaryExtractionInput,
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
  const fileSystem = project.getFileSystem();
  for (const [path, contents] of sources) {
    fileSystem.writeFileSync(`/${path}`, contents);
    project.addSourceFileAtPath(`/${path}`);
  }
  const host = createVirtualModuleHost(fileSystem);
  const resolutionCache = ts.createModuleResolutionCache("/", (name) => name, compilerOptions);
  const aliasResolverFor = createAliasResolver(fileSystem, configs);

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

  const imports: Evidence["imports"] = [];
  const declarations: Evidence["declarations"] = [];
  for (const path of sources.keys()) {
    const source = project.getSourceFileOrThrow(`/${path}`);
    const resolveAlias = aliasResolverFor(`/${path}`, tests.has(path));
    for (const node of source.getImportDeclarations()) {
      const specifier = node.getModuleSpecifierValue();
      imports.push({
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
      imports.push({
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
        if (name) declarations.push({ kind, name, source: location(path, node) });
      }
    }
  }
  if (!boundaryInput) return { imports, declarations };
  const httpBoundaries = extractHttpBoundaries({
    project,
    sourcePaths: sources.keys(),
    tests,
    boundaryConfigs: boundaryInput.boundaryConfigs,
    packageDirectories: boundaryInput.packageDirectories,
    imports,
  });
  return { imports, declarations, httpBoundaries };
}
