import { Project, ts, type Node } from "ts-morph";
import { createAliasResolver } from "./resolve-alias.js";
import type { Citation, Evidence } from "./schema.js";

function location(path: string, node: Node): Citation {
  return { path, startLine: node.getStartLineNumber(), endLine: node.getEndLineNumber() };
}

/** Index only the TypeScript text selected by the repository collector. */
export function extractStructure(
  sources: Map<string, string>, configs: Map<string, string>, tests: Set<string>,
) {
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      noLib: true,
    },
  });
  const fileSystem = project.getFileSystem();
  for (const [path, contents] of sources) {
    fileSystem.writeFileSync(`/${path}`, contents);
    project.addSourceFileAtPath(`/${path}`);
  }
  const aliasResolverFor = createAliasResolver(fileSystem, configs);

  const imports: Evidence["imports"] = [];
  const declarations: Evidence["declarations"] = [];
  for (const path of sources.keys()) {
    const source = project.getSourceFileOrThrow(`/${path}`);
    const resolveAlias = aliasResolverFor(`/${path}`, tests.has(path));
    for (const node of source.getImportDeclarations()) {
      const specifier = node.getModuleSpecifierValue();
      const resolved = specifier.startsWith("./") || specifier.startsWith("../")
        ? node.getModuleSpecifierSourceFile()?.getFilePath().slice(1)
        : resolveAlias(specifier);
      imports.push({
        source: location(path, node),
        specifier,
        target: resolved && sources.has(resolved) ? resolved : null,
        typeOnly: node.isTypeOnly(),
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
  return { imports, declarations };
}
