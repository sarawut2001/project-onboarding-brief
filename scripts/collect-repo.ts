import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { LOCKFILE_MANAGERS, discoverPackages } from "./discover-packages.js";
import { extractStructure, type IncrementalStructureCache } from "./extract-structure.js";
import { entryPoint, isMainModule, openRepository, readEvidenceFile } from "./repository.js";
import { evidenceSchema, type Evidence } from "./schema.js";

const tsSourceFile = /\.(?:ts|tsx|mts|cts)$/i;
const jsSourceFile = /\.(?:js|jsx|mjs|cjs)$/i;
const minifiedJsFile = /\.(?:min|bundle)\.(?:js|mjs|cjs)$/i;
const pySourceFile = /\.(?:py|pyi)$/i;
const goSourceFile = /\.go$/i;
const tsConfigFile = /^tsconfig.*\.json$/;
const pythonManifestPattern = /^(?:pyproject\.toml|Pipfile|requirements(?:-[^/]+)?\.txt)$/i;
const goManifestNames = new Set(["go.mod", "go.work"]);
const manifestFiles = new Set(["package.json", ...Object.keys(LOCKFILE_MANAGERS)]);
const lockfileNames = new Set(Object.keys(LOCKFILE_MANAGERS));
const workspaceConfigFiles = new Set([
  "nx.json",
  "project.json",
  "proxy.conf.json",
  "angular.json",
  "nest-cli.json",
  "pnpm-workspace.yaml",
  "bunfig.toml",
  "Makefile",
  ".nvmrc",
  ".node-version",
  ".gitignore",
  "pytest.ini",
  "setup.cfg",
  "setup.py",
  "tox.ini",
  "ruff.toml",
  ".ruff.toml",
  "mypy.ini",
  ".python-version",
  "alembic.ini",
  ".golangci.yml",
  ".golangci.yaml",
  ".goreleaser.yml",
  ".goreleaser.yaml",
  "sqlc.yaml",
  "sqlc.yml",
]);
const safeEnvTemplates = new Set([".env.example", ".env.sample", ".env.template"]);
const runnerConfigFile =
  /^(?:jest\.(?:config|preset)|vitest\.config|next\.config|playwright\.config|vite\.config|drizzle\.config|eslint\.config)(?:\.[^.]+)*\.(?:ts|mts|cts|js|mjs|cjs|json)$/i;
const excluded = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "out",
  "__pycache__",
  ".venv",
  "venv",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".eggs",
  "vendor",
]);

export interface ClassifyOptions {
  includeJs?: boolean;
  includePy?: boolean;
  includeGo?: boolean;
}

export function classifyRepoFile(
  path: string,
  options: boolean | ClassifyOptions = true,
): Evidence["files"][number]["kind"] | undefined {
  const includeJs = typeof options === "boolean" ? options : (options.includeJs ?? true);
  const includePy = typeof options === "boolean" ? true : (options.includePy ?? true);
  const includeGo = typeof options === "boolean" ? true : (options.includeGo ?? true);
  const segments = path.split("/");
  const directories = segments.slice(0, -1);
  if (directories.some((segment) => excluded.has(segment) || /^\.env(?:\.|$)/i.test(segment))) {
    return undefined;
  }
  const name = basename(path);
  const lowerName = name.toLowerCase();
  if (excluded.has(name) || (/^\.env(?:\.|$)/i.test(name) && !safeEnvTemplates.has(lowerName))) {
    return undefined;
  }
  if (manifestFiles.has(name) || pythonManifestPattern.test(name) || goManifestNames.has(name)) return "manifest";
  if (workspaceConfigFiles.has(name) || safeEnvTemplates.has(lowerName) ||
      tsConfigFile.test(name) || runnerConfigFile.test(name) ||
      /^(?:(?:docker-)?compose.*\.ya?ml|Dockerfile(?:\..*)?)$/.test(name) ||
      /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) return "config";
  if (tsSourceFile.test(name) || (includeJs && jsSourceFile.test(name) && !minifiedJsFile.test(name))) {
    return /\.(?:test|spec|e2e-spec)\.[^.]+$/i.test(name) || segments.includes("__tests__")
      ? "test" : "source";
  }
  if (includePy && pySourceFile.test(name)) {
    if (name === "conftest.py") return "config";
    if (name === "__init__.py" || /\.pyi$/i.test(name)) return "source";
    return /^(?:tests?|test_[^/]+|[^/]+_test)\.py$/i.test(name) ||
        directories.some((segment) => segment === "test" || segment === "tests")
      ? "test" : "source";
  }
  if (includeGo && goSourceFile.test(name)) {
    return /_test\.go$/i.test(name) ? "test" : "source";
  }
  if (/\.(?:md|mdx)$/i.test(name)) return "docs";
  if (/\.(?:sql|prisma)$/i.test(name)) return "schema";
  if (/\.html$/i.test(name)) return "template";
  if (/\.csv$/i.test(name)) return "fixture";
  if (/\.(?:sh|bash|zsh|ksh)$/i.test(name)) return "script";
}

export interface CollectEvidenceOptions {
  includeJs?: boolean;
  includePy?: boolean;
  includeGo?: boolean;
  baseEvidence?: Evidence;
}

const boundaryConfigPattern = /^(?:proxy\.conf\.json|(?:next|vite)\.config(?:\.[^.]+)*\.(?:ts|mts|cts|js|mjs|cjs))$/i;

function buildIncrementalCache(
  base: Evidence | undefined,
  snapshot: Evidence["snapshot"],
  currentFiles: Evidence["files"],
  sources: Map<string, string>,
  configs: Map<string, string>,
  packageDirectories: string[],
): IncrementalStructureCache | undefined {
  if (!base || !base.httpBoundaries || base.snapshot.scope !== snapshot.scope) return undefined;
  const oldFilesByPath = new Map(base.files.map((file) => [file.path, file]));

  // Any tsconfig, Python manifest, Go module/workspace manifest, or package layout change requires full resolution across files.
  const isLayoutConfig = (filePath: string): boolean => {
    const fileName = basename(filePath);
    return tsConfigFile.test(fileName) || pythonManifestPattern.test(fileName) || goManifestNames.has(fileName);
  };
  const oldLayoutConfigs = [...oldFilesByPath.values()].filter((file) => isLayoutConfig(file.path));
  const currLayoutConfigs = currentFiles.filter((file) => isLayoutConfig(file.path));
  if (oldLayoutConfigs.length !== currLayoutConfigs.length) return undefined;
  for (const oldCfg of oldLayoutConfigs) {
    const currFile = currentFiles.find((file) => file.path === oldCfg.path);
    if (!currFile || currFile.sha256 !== oldCfg.sha256) return undefined;
  }
  const oldPkgDirs = [...new Set((base.packages ?? []).map((pkg) => pkg.directory))].sort();
  const newPkgDirs = [...new Set(packageDirectories)].sort();
  if (oldPkgDirs.length !== newPkgDirs.length || oldPkgDirs.some((dir, i) => dir !== newPkgDirs[i])) {
    return undefined;
  }

  const oldSourceFiles = new Map(
    base.files
      .filter((file) => file.kind === "source" || file.kind === "test")
      .map((file) => [file.path, file]),
  );
  const currFileMap = new Map(currentFiles.map((file) => [file.path, file]));
  const added = new Set<string>();
  const removed = new Set<string>();
  const dirty = new Set<string>();

  for (const path of sources.keys()) {
    const oldFile = oldSourceFiles.get(path);
    const currFile = currFileMap.get(path);
    if (!oldFile) {
      added.add(path);
      dirty.add(path);
    } else if (!currFile || currFile.sha256 !== oldFile.sha256 || currFile.kind !== oldFile.kind) {
      dirty.add(path);
    }
  }
  for (const oldPath of oldSourceFiles.keys()) {
    if (!sources.has(oldPath)) removed.add(oldPath);
  }

  const hubPaths = new Set<string>([
    ...base.httpBoundaries.appPrefixes.map((item) => item.source.path),
    ...base.httpBoundaries.clientBaseUrls.map((item) => item.source.path),
  ]);
  const isPythonOrGo = (path: string) => pySourceFile.test(path) || goSourceFile.test(path);
  const staticEcosystems = [
    {
      name: "python",
      matches: (path: string) => pySourceFile.test(path),
      hubPattern: /\b(?:FastAPI|APIRouter|Flask|Blueprint|include_router|register_blueprint|urlpatterns)\b/,
    },
    {
      name: "go",
      matches: (path: string) => goSourceFile.test(path),
      hubPattern: /\b(?:NewServeMux|HandleFunc|Handle|gin|echo|fiber|chi|Group|Route|Mount)\b/,
    },
  ] as const;

  // If any TS/JS hub file (global prefix, mount hub, or axios.create) was modified or deleted, fall back cleanly.
  for (const hubPath of hubPaths) {
    if (!isPythonOrGo(hubPath) && (dirty.has(hubPath) || removed.has(hubPath))) {
      return undefined;
    }
  }

  if (added.size > 0 || removed.size > 0) {
    for (const edge of base.imports) {
      if ((added.size > 0 && edge.target === null) ||
          (edge.target !== null && removed.has(edge.target))) {
        if (sources.has(edge.source.path)) dirty.add(edge.source.path);
      }
    }
  }

  for (const ecosystem of staticEcosystems) {
    const addedOrRemoved =
      [...added].some((path) => ecosystem.matches(path)) ||
      [...removed].some((path) => ecosystem.matches(path));
    const hubChanged = [...dirty, ...removed].some((path) =>
      ecosystem.matches(path) && (
        hubPaths.has(path) ||
        removed.has(path) ||
        ecosystem.hubPattern.test(sources.get(path) ?? "")
      ),
    );
    if (addedOrRemoved || hubChanged) {
      for (const path of sources.keys()) {
        if (ecosystem.matches(path)) dirty.add(path);
      }
    }
  }

  const tsDirty = [...dirty].some((path) => !isPythonOrGo(path));
  const pyDirty = [...dirty].some((path) => pySourceFile.test(path));
  const goDirty = [...dirty].some((path) => goSourceFile.test(path));

  // Only include matching-ecosystem existing hubs when dirty source files need boundary context.
  const active = new Set(dirty);
  for (const hubPath of hubPaths) {
    if (!sources.has(hubPath)) continue;
    const hubNeeded = pySourceFile.test(hubPath)
      ? pyDirty
      : goSourceFile.test(hubPath)
        ? goDirty
        : tsDirty;
    if (hubNeeded) active.add(hubPath);
  }
  if (active.size * 2 >= sources.size && sources.size > 8) return undefined;

  const cachedPaths = new Set<string>();
  for (const path of sources.keys()) {
    if (!active.has(path)) cachedPaths.add(path);
  }

  return {
    cachedPaths,
    hubPaths,
    imports: base.imports,
    declarations: base.declarations,
    httpBoundaries: base.httpBoundaries,
  };
}

export function collectEvidence(directory: string, options: CollectEvidenceOptions = {}): Evidence {
  const includeJs = options.includeJs ?? true;
  const includePy = options.includePy ?? true;
  const includeGo = options.includeGo ?? true;
  const { root, snapshot, paths } = openRepository(directory);
  const files: Evidence["files"] = [];
  const skipped: Evidence["skipped"] = [];
  const sources = new Map<string, string>();
  const configs = new Map<string, string>();
  const boundaryConfigs = new Map<string, string>();
  const configPaths = new Set<string>();
  const manifests = new Map<string, string>();
  const lockfiles = new Set<string>();
  const tests = new Set<string>();

  for (const path of paths) {
    const kind = classifyRepoFile(path, { includeJs, includePy, includeGo });
    if (!kind || /[\\\u0000-\u001f]/.test(path)) continue;
    const name = basename(path);

    try {
      const { text, sha256, lineCount } = readEvidenceFile(root, path);
      files.push({ path, kind, sha256, lineCount });
      if (kind === "source" || kind === "test") sources.set(path, text);
      if (kind === "test") tests.add(path);
      if (kind === "config") {
        configPaths.add(path);
        if (tsConfigFile.test(name)) configs.set(path, text);
        if (boundaryConfigPattern.test(name)) boundaryConfigs.set(path, text);
      }
      if (kind === "manifest") {
        if (name === "package.json" || pythonManifestPattern.test(name) || goManifestNames.has(name)) {
          manifests.set(path, text);
        } else if (lockfileNames.has(name)) {
          lockfiles.add(path);
        }
      }
    } catch (error) {
      const reason = error instanceof Error && !("code" in error)
        ? error.message : "File is missing or unreadable";
      skipped.push({ path, reason });
      // Symlink and boundary checks succeed before size/NUL rejections, so lockfile presence stays trustworthy.
      if (kind === "manifest" && lockfileNames.has(name) &&
          (reason === "File exceeds 256 KiB" || reason === "File is not plain text")) {
        lockfiles.add(path);
      }
    }
  }

  const packageSummary = discoverPackages({ manifests, lockfiles, configPaths });
  const packageDirectories = packageSummary.packages.map((pkg) => pkg.directory);
  const incremental = buildIncrementalCache(
    options.baseEvidence,
    snapshot,
    files,
    sources,
    configs,
    packageDirectories,
  );

  return evidenceSchema.parse({
    version: 1,
    snapshot,
    ...packageSummary,
    files,
    skipped,
    ...extractStructure(sources, configs, tests, { boundaryConfigs, packageDirectories, manifests }, incremental),
  });
}

if (isMainModule(import.meta.url)) {
  entryPoint(() => {
    const args = process.argv.slice(2);
    let includeJs = true;
    let includePy = true;
    let includeGo = true;
    let basePath: string | undefined;
    const positional: string[] = [];

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--no-js") {
        includeJs = false;
      } else if (arg === "--no-py") {
        includePy = false;
      } else if (arg === "--no-go") {
        includeGo = false;
      } else if (arg === "--base") {
        const next = args[++i];
        if (!next) throw new Error("Missing path after --base");
        basePath = next;
      } else if (arg.startsWith("--")) {
        throw new Error(`Unknown option: ${arg}`);
      } else {
        positional.push(arg);
      }
    }

    const [directory, output, extra] = positional;
    if (!directory || !output || extra) {
      throw new Error("Usage: npm run collect -- <repo-directory> <evidence.json> [--no-js] [--no-py] [--no-go] [--base <old-evidence.json>]");
    }
    const baseEvidence = basePath
      ? evidenceSchema.parse(JSON.parse(readFileSync(basePath, "utf8")))
      : undefined;
    const evidence = collectEvidence(directory, { includeJs, includePy, includeGo, baseEvidence });
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, JSON.stringify(evidence, null, 2) + "\n");
    console.log(`Collected ${evidence.files.length} files and ${evidence.imports.length} imports to ${output}`);
  });
}
