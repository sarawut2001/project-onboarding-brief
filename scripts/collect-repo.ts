import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { extractStructure } from "./extract-structure.js";
import { entryPoint, openRepository, readEvidenceFile } from "./repository.js";
import { evidenceSchema, type Evidence } from "./schema.js";

const sourceFile = /\.(?:ts|tsx|mts|cts)$/i;
const tsConfigFile = /^tsconfig.*\.json$/;
const workspaceConfigFiles = new Set([
  "nx.json",
  "project.json",
  "proxy.conf.json",
  "angular.json",
  "nest-cli.json",
  "pnpm-workspace.yaml",
  "Makefile",
  ".nvmrc",
  ".node-version",
  ".gitignore",
]);
const safeEnvTemplates = new Set([".env.example", ".env.sample", ".env.template"]);
const runnerConfigFile = /^(?:jest\.(?:config|preset)|vitest\.config|next\.config)\.(?:js|mjs|cjs|json)$/i;
const excluded = new Set([".git", "node_modules", "dist", "build", "coverage", "out"]);

function classify(path: string): Evidence["files"][number]["kind"] | undefined {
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
  if (sourceFile.test(path)) {
    return /\.(?:test|spec|e2e-spec)\.[^.]+$/i.test(name) || segments.includes("__tests__")
      ? "test" : "source";
  }
  if (name === "package.json" || name === "package-lock.json") return "manifest";
  if (workspaceConfigFiles.has(name) || safeEnvTemplates.has(lowerName) ||
      tsConfigFile.test(name) || runnerConfigFile.test(name) ||
      /^(?:(?:docker-)?compose.*\.ya?ml|Dockerfile(?:\..*)?)$/.test(name) ||
      /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) return "config";
  if (/\.(?:md|mdx)$/i.test(name)) return "docs";
  if (/\.(?:sql|prisma)$/i.test(name)) return "schema";
  if (/\.html$/i.test(name)) return "template";
  if (/\.csv$/i.test(name)) return "fixture";
  if (/\.(?:sh|bash|zsh|ksh)$/i.test(name)) return "script";
}

export function collectEvidence(directory: string): Evidence {
  const { root, snapshot, paths } = openRepository(directory);
  const files: Evidence["files"] = [];
  const skipped: Evidence["skipped"] = [];
  const sources = new Map<string, string>();
  const configs = new Map<string, string>();
  const tests = new Set<string>();

  for (const path of paths) {
    const kind = classify(path);
    if (!kind || /[\\\u0000-\u001f]/.test(path)) continue;

    try {
      const { text, sha256, lineCount } = readEvidenceFile(root, path);
      files.push({ path, kind, sha256, lineCount });
      if (kind === "source" || kind === "test") sources.set(path, text);
      if (kind === "test") tests.add(path);
      if (kind === "config" && tsConfigFile.test(basename(path))) configs.set(path, text);
    } catch (error) {
      const reason = error instanceof Error && !("code" in error)
        ? error.message : "File is missing or unreadable";
      skipped.push({ path, reason });
    }
  }

  return evidenceSchema.parse({
    version: 1, snapshot, files, skipped, ...extractStructure(sources, configs, tests),
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  entryPoint(() => {
    const [directory, output, extra] = process.argv.slice(2);
    if (!directory || !output || extra) {
      throw new Error("Usage: npm run collect -- <repo-directory> <evidence.json>");
    }
    const evidence = collectEvidence(directory);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, JSON.stringify(evidence, null, 2) + "\n");
    console.log(`Collected ${evidence.files.length} files and ${evidence.imports.length} imports to ${output}`);
  });
}
