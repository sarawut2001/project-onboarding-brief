import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { LOCKFILE_MANAGERS, discoverPackages } from "./discover-packages.js";
import { extractStructure } from "./extract-structure.js";
import { entryPoint, isMainModule, openRepository, readEvidenceFile } from "./repository.js";
import { evidenceSchema, type Evidence } from "./schema.js";

const tsSourceFile = /\.(?:ts|tsx|mts|cts)$/i;
const jsSourceFile = /\.(?:js|jsx|mjs|cjs)$/i;
const minifiedJsFile = /\.(?:min|bundle)\.(?:js|mjs|cjs)$/i;
const tsConfigFile = /^tsconfig.*\.json$/;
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
]);
const safeEnvTemplates = new Set([".env.example", ".env.sample", ".env.template"]);
const runnerConfigFile =
  /^(?:jest\.(?:config|preset)|vitest\.config|next\.config|playwright\.config|vite\.config|drizzle\.config|eslint\.config)(?:\.[^.]+)*\.(?:ts|mts|cts|js|mjs|cjs|json)$/i;
const excluded = new Set([".git", "node_modules", "dist", "build", "coverage", "out"]);

function classify(path: string, includeJs: boolean): Evidence["files"][number]["kind"] | undefined {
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
  if (manifestFiles.has(name)) return "manifest";
  if (workspaceConfigFiles.has(name) || safeEnvTemplates.has(lowerName) ||
      tsConfigFile.test(name) || runnerConfigFile.test(name) ||
      /^(?:(?:docker-)?compose.*\.ya?ml|Dockerfile(?:\..*)?)$/.test(name) ||
      /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) return "config";
  if (tsSourceFile.test(name) || (includeJs && jsSourceFile.test(name) && !minifiedJsFile.test(name))) {
    return /\.(?:test|spec|e2e-spec)\.[^.]+$/i.test(name) || segments.includes("__tests__")
      ? "test" : "source";
  }
  if (/\.(?:md|mdx)$/i.test(name)) return "docs";
  if (/\.(?:sql|prisma)$/i.test(name)) return "schema";
  if (/\.html$/i.test(name)) return "template";
  if (/\.csv$/i.test(name)) return "fixture";
  if (/\.(?:sh|bash|zsh|ksh)$/i.test(name)) return "script";
}

export interface CollectEvidenceOptions {
  includeJs?: boolean;
}

const boundaryConfigPattern = /^(?:proxy\.conf\.json|(?:next|vite)\.config(?:\.[^.]+)*\.(?:ts|mts|cts|js|mjs|cjs))$/i;

export function collectEvidence(directory: string, options: CollectEvidenceOptions = {}): Evidence {
  const includeJs = options.includeJs ?? true;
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
    const kind = classify(path, includeJs);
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
        if (name === "package.json") manifests.set(path, text);
        else if (lockfileNames.has(name)) lockfiles.add(path);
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
  return evidenceSchema.parse({
    version: 1,
    snapshot,
    ...packageSummary,
    files,
    skipped,
    ...extractStructure(sources, configs, tests, { boundaryConfigs, packageDirectories }),
  });
}

if (isMainModule(import.meta.url)) {
  entryPoint(() => {
    const args = process.argv.slice(2);
    const includeJs = !args.includes("--no-js");
    const positional = args.filter((arg) => arg !== "--no-js");
    const [directory, output, extra] = positional;
    if (!directory || !output || extra || positional.some((arg) => arg.startsWith("--"))) {
      throw new Error("Usage: npm run collect -- <repo-directory> <evidence.json> [--no-js]");
    }
    const evidence = collectEvidence(directory, { includeJs });
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, JSON.stringify(evidence, null, 2) + "\n");
    console.log(`Collected ${evidence.files.length} files and ${evidence.imports.length} imports to ${output}`);
  });
}
