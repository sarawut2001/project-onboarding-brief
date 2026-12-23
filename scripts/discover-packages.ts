import { basename, posix } from "node:path";
import type { DiscoveredPackage, PackageManagerName } from "./schema.js";

export const LOCKFILE_MANAGERS: Readonly<Record<string, PackageManagerName>> = {
  "package-lock.json": "npm",
  "pnpm-lock.yaml": "pnpm",
  "yarn.lock": "yarn",
  "bun.lock": "bun",
  "bun.lockb": "bun",
};

const FRAMEWORK_DEPENDENCIES: ReadonlyArray<readonly [string, string]> = [
  ["next", "next"],
  ["elysia", "elysia"],
  ["@nestjs/core", "nestjs"],
  ["@angular/core", "angular"],
  ["express", "express"],
  ["fastify", "fastify"],
  ["hono", "hono"],
  ["react", "react"],
  ["vue", "vue"],
  ["drizzle-orm", "drizzle"],
  ["prisma", "prisma"],
  ["@prisma/client", "prisma"],
  ["vitest", "vitest"],
  ["jest", "jest"],
  ["@playwright/test", "playwright"],
  ["playwright", "playwright"],
];

interface ParsedManifest {
  path: string;
  directory: string;
  name: string | null;
  packageManagerField: string | null;
  managerFromField: PackageManagerName | null;
  lockfiles: string[];
  hasWorkspacesField: boolean;
  workspacePatterns: string[];
  hasWorkspaceContainer: boolean;
  scriptNames: string[];
  scripts: Record<string, string>;
  frameworks: string[];
  managers: Set<PackageManagerName>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function packageDir(filePath: string): string {
  const dir = posix.dirname(filePath);
  return dir === "." ? "." : dir;
}

function relativeChild(parentDir: string, childDir: string): string | undefined {
  if (parentDir === ".") return childDir === "." ? undefined : childDir;
  if (!childDir.startsWith(`${parentDir}/`)) return undefined;
  return childDir.slice(parentDir.length + 1);
}

function compileGlob(pattern: string): RegExp {
  const cleaned = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  let source = "^";
  for (let index = 0; index < cleaned.length; index++) {
    const ch = cleaned[index];
    if (ch === "*") {
      if (cleaned[index + 1] === "*") {
        source += ".*";
        index++;
      } else {
        source += "[^/]*";
      }
    } else {
      source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`);
}

function matchesWorkspaceGlobs(relPath: string, patterns: string[]): boolean {
  let matched = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    const body = (negated ? pattern.slice(1) : pattern).trim();
    if (!body) continue;
    if (compileGlob(body).test(relPath)) matched = !negated;
  }
  return matched;
}

function extractWorkspacePatterns(raw: unknown): { hasWorkspacesField: boolean; patterns: string[] } {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.packages)
      ? raw.packages
      : undefined;
  if (!list) return { hasWorkspacesField: false, patterns: [] };
  const patterns = list.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return { hasWorkspacesField: true, patterns };
}

function detectFrameworks(manifest: Record<string, unknown>): string[] {
  const depNames = new Set<string>();
  for (const section of ["dependencies", "devDependencies"] as const) {
    const record = manifest[section];
    if (!isRecord(record)) continue;
    for (const name of Object.keys(record)) depNames.add(name);
  }
  const frameworks = new Set<string>();
  for (const [dep, framework] of FRAMEWORK_DEPENDENCIES) {
    if (depNames.has(dep)) frameworks.add(framework);
  }
  return [...frameworks].sort();
}

function parseManagerField(value: unknown): { raw: string | null; manager: PackageManagerName | null } {
  if (typeof value !== "string" || !value.trim()) return { raw: null, manager: null };
  const trimmed = value.trim();
  const match = trimmed.match(/^(npm|pnpm|yarn|bun)(?:@|$)/);
  return {
    raw: trimmed,
    manager: match ? (match[1] as PackageManagerName) : null,
  };
}

function hasFileInDir(paths: Set<string>, dir: string, name: string): boolean {
  return paths.has(dir === "." ? name : `${dir}/${name}`);
}

function hasNxProjectBelow(configPaths: Set<string>, dir: string): boolean {
  for (const path of configPaths) {
    if (basename(path) !== "project.json") continue;
    if (dir === "." || path.startsWith(`${dir}/`)) return true;
  }
  return false;
}

/** Summarize package manifests, lockfiles, frameworks, and workspace roles. */
export function discoverPackages(input: {
  manifests: Map<string, string>;
  lockfiles: Set<string>;
  configPaths: Set<string>;
}): { packageManagers: PackageManagerName[]; packages: DiscoveredPackage[] } {
  const lockfilesByDir = new Map<string, string[]>();
  const globalManagers = new Set<PackageManagerName>();

  for (const lockfile of [...input.lockfiles].sort()) {
    const dir = packageDir(lockfile);
    const list = lockfilesByDir.get(dir) ?? [];
    list.push(lockfile);
    lockfilesByDir.set(dir, list);
    const manager = LOCKFILE_MANAGERS[basename(lockfile)];
    if (manager) globalManagers.add(manager);
  }
  for (const configPath of input.configPaths) {
    const name = basename(configPath);
    if (name === "pnpm-workspace.yaml") globalManagers.add("pnpm");
    if (name === "bunfig.toml") globalManagers.add("bun");
  }

  const parsed: ParsedManifest[] = [];
  for (const [path, contents] of [...input.manifests.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const dir = packageDir(path);
    const dirLockfiles = lockfilesByDir.get(dir) ?? [];
    const managers = new Set<PackageManagerName>();
    for (const lockfile of dirLockfiles) {
      const manager = LOCKFILE_MANAGERS[basename(lockfile)];
      if (manager) managers.add(manager);
    }
    if (hasFileInDir(input.configPaths, dir, "pnpm-workspace.yaml")) managers.add("pnpm");
    if (hasFileInDir(input.configPaths, dir, "bunfig.toml")) managers.add("bun");

    let json: Record<string, unknown> = {};
    try {
      const data = JSON.parse(contents);
      if (isRecord(data)) json = data;
    } catch {
      // Malformed JSON still surfaces manifest location and lockfiles cleanly.
    }

    const name = typeof json.name === "string" && json.name.trim() ? json.name.trim() : null;
    const { raw: packageManagerField, manager: managerFromField } = parseManagerField(json.packageManager);
    if (managerFromField) managers.add(managerFromField);

    const { hasWorkspacesField, patterns } = extractWorkspacePatterns(json.workspaces);
    const hasPnpmWorkspace = hasFileInDir(input.configPaths, dir, "pnpm-workspace.yaml");
    const hasNxContainer = hasFileInDir(input.configPaths, dir, "nx.json") && hasNxProjectBelow(input.configPaths, dir);
    const scriptNames = isRecord(json.scripts)
      ? Object.keys(json.scripts).filter((key) => key.trim().length > 0)
      : [];
    const scripts: Record<string, string> = {};
    if (isRecord(json.scripts)) {
      for (const key of Object.keys(json.scripts).sort()) {
        if (!key.trim()) continue;
        const val = json.scripts[key];
        if (typeof val === "string") scripts[key] = val;
      }
    }

    for (const manager of managers) globalManagers.add(manager);

    parsed.push({
      path,
      directory: dir,
      name,
      packageManagerField,
      managerFromField,
      lockfiles: dirLockfiles,
      hasWorkspacesField,
      workspacePatterns: patterns,
      hasWorkspaceContainer: hasWorkspacesField || hasPnpmWorkspace || hasNxContainer,
      scriptNames,
      scripts,
      frameworks: detectFrameworks(json),
      managers,
    });
  }

  const packages: DiscoveredPackage[] = parsed.map((pkg) => {
    let role: DiscoveredPackage["workspaceRole"];
    let inheritedManagers = new Set<PackageManagerName>(pkg.managers);

    if (pkg.hasWorkspaceContainer) {
      role = "workspace-root";
    } else {
      const ancestors = parsed.filter((candidate) =>
        candidate.path !== pkg.path && relativeChild(candidate.directory, pkg.directory) !== undefined);
      const workspaceAncestor = ancestors.find((candidate) => {
        if (!candidate.hasWorkspaceContainer) return false;
        if (candidate.workspacePatterns.length > 0) {
          const rel = relativeChild(candidate.directory, pkg.directory)!;
          return matchesWorkspaceGlobs(rel, candidate.workspacePatterns);
        }
        return true;
      });

      if (workspaceAncestor) {
        role = "workspace-member";
        if (inheritedManagers.size === 0) {
          for (const manager of workspaceAncestor.managers) inheritedManagers.add(manager);
        }
      } else if (pkg.directory === "." && parsed.length > 1) {
        role = "root";
      } else if (parsed.length === 1) {
        role = "single-package";
      } else {
        role = "standalone-subproject";
      }
    }

    return {
      path: pkg.path,
      directory: pkg.directory,
      name: pkg.name,
      packageManagerField: pkg.packageManagerField,
      detectedManagers: [...inheritedManagers].sort() as PackageManagerName[],
      lockfiles: pkg.lockfiles,
      workspaceRole: role,
      hasWorkspaces: pkg.hasWorkspacesField,
      scriptNames: pkg.scriptNames,
      scripts: pkg.scripts,
      frameworks: pkg.frameworks,
    };
  });

  return {
    packageManagers: [...globalManagers].sort() as PackageManagerName[],
    packages,
  };
}
