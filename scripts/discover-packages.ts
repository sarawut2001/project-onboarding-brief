import { basename, posix } from "node:path";
import type { DiscoveredPackage, PackageManagerName } from "./schema.js";

export const LOCKFILE_MANAGERS: Readonly<Record<string, PackageManagerName>> = {
  "package-lock.json": "npm",
  "pnpm-lock.yaml": "pnpm",
  "yarn.lock": "yarn",
  "bun.lock": "bun",
  "bun.lockb": "bun",
  "uv.lock": "uv",
  "poetry.lock": "poetry",
  "Pipfile.lock": "pipenv",
  "go.sum": "go",
};

type PackageEcosystem = "node" | "python" | "go";

const LOCKFILE_ECOSYSTEM: Readonly<Record<string, PackageEcosystem>> = {
  "package-lock.json": "node",
  "pnpm-lock.yaml": "node",
  "yarn.lock": "node",
  "bun.lock": "node",
  "bun.lockb": "node",
  "uv.lock": "python",
  "poetry.lock": "python",
  "Pipfile.lock": "python",
  "go.sum": "go",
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

const PYTHON_FRAMEWORK_DEPENDENCIES: ReadonlyArray<readonly [string, string]> = [
  ["fastapi", "fastapi"],
  ["django", "django"],
  ["djangorestframework", "django"],
  ["flask", "flask"],
  ["starlette", "starlette"],
  ["sqlalchemy", "sqlalchemy"],
  ["flask-sqlalchemy", "sqlalchemy"],
  ["alembic", "alembic"],
  ["pytest", "pytest"],
  ["pydantic", "pydantic"],
  ["celery", "celery"],
];

const GO_FRAMEWORK_DEPENDENCIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^github\.com\/gin-gonic\/gin(?:\/v\d+)?(?:\/|$)/, "gin"],
  [/^github\.com\/labstack\/echo(?:\/v\d+)?(?:\/|$)/, "echo"],
  [/^github\.com\/gofiber\/fiber(?:\/v\d+)?(?:\/|$)/, "fiber"],
  [/^github\.com\/go-chi\/chi(?:\/v\d+)?(?:\/|$)/, "chi"],
  [/^github\.com\/gorilla\/mux(?:\/v\d+)?(?:\/|$)/, "gorilla-mux"],
  [/^gorm\.io\/gorm(?:\/|$)/, "gorm"],
  [/^github\.com\/sqlc-dev\/sqlc(?:\/|$)/, "sqlc"],
  [/^github\.com\/kyleconroy\/sqlc(?:\/|$)/, "sqlc"],
  [/^github\.com\/stretchr\/testify(?:\/|$)/, "testify"],
];

interface ParsedManifest {
  ecosystem: PackageEcosystem;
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

function normalizePythonPackageName(raw: string): string {
  return raw.trim().toLowerCase().replace(/[-_.]+/g, "-");
}

function extractPep508Name(spec: string): string | null {
  const cleaned = spec.trim();
  if (!cleaned) return null;
  const match = cleaned.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/);
  return match ? normalizePythonPackageName(match[1]) : null;
}

function parseRequirementsTxt(contents: string): string[] {
  const deps: string[] = [];
  for (const rawLine of contents.split(/\r?\n/)) {
    const noComment = rawLine.replace(/(?:^|\s)#.*$/, "").trim();
    if (!noComment || noComment.startsWith("-")) continue;
    const withoutMarker = noComment.split(";")[0]?.trim() ?? "";
    if (!withoutMarker) continue;
    const name = extractPep508Name(withoutMarker);
    if (name) deps.push(name);
  }
  return deps;
}

type TomlValue = string | boolean | string[] | Record<string, unknown>;

function stripTomlComment(line: string): string {
  let quote: "'" | '"' | null = null;
  let triple = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (triple && line.slice(i, i + 3) === quote.repeat(3)) {
        quote = null;
        triple = false;
        i += 2;
      } else if (!triple && ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (line.slice(i, i + 3) === ch.repeat(3)) {
        quote = ch;
        triple = true;
        i += 2;
      } else {
        quote = ch;
      }
      continue;
    }
    if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function countTomlBracketBalance(text: string): number {
  let balance = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "[") balance++;
    else if (ch === "]") balance--;
  }
  return balance;
}

function parseTomlStringToken(raw: string): string | null {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function parseTomlStringArray(raw: string): string[] {
  const inner = raw.trim().replace(/^\[/, "").replace(/\]$/, "");
  const items: string[] = [];
  let quote: "'" | '"' | null = null;
  let current = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < inner.length) {
        current += inner[++i];
        continue;
      }
      if (ch === quote) {
        items.push(current);
        current = "";
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current = "";
    }
  }
  return items;
}

function parseTomlValue(raw: string): TomlValue {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed.startsWith("[")) return parseTomlStringArray(trimmed);
  const str = parseTomlStringToken(trimmed);
  if (str !== null) return str;
  if (trimmed.startsWith("{")) return {};
  return trimmed;
}

function parsePythonToml(contents: string): {
  sections: Set<string>;
  entries: Map<string, Map<string, TomlValue>>;
} {
  const sections = new Set<string>();
  const entries = new Map<string, Map<string, TomlValue>>();
  let currentSection = "";
  const lines = contents.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const clean = stripTomlComment(lines[i]).trim();
    if (!clean) continue;
    const headerMatch = clean.match(/^\[+([^\]]+)\]+$/);
    if (headerMatch) {
      currentSection = headerMatch[1].trim().replace(/['"]/g, "");
      sections.add(currentSection);
      continue;
    }
    const eqIndex = clean.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = clean.slice(0, eqIndex).trim().replace(/^['"]|['"]$/g, "");
    let rawVal = clean.slice(eqIndex + 1).trim();

    if (rawVal.startsWith("[") && countTomlBracketBalance(rawVal) > 0) {
      while (i + 1 < lines.length && countTomlBracketBalance(rawVal) > 0) {
        i++;
        rawVal += " " + stripTomlComment(lines[i]).trim();
      }
    }

    const sectionMap = entries.get(currentSection) ?? new Map<string, TomlValue>();
    sectionMap.set(key, parseTomlValue(rawVal));
    entries.set(currentSection, sectionMap);
  }
  return { sections, entries };
}

function isPythonManifestName(name: string): boolean {
  return name === "pyproject.toml" || name === "Pipfile" || /^requirements(?:-[^/]+)?\.txt$/i.test(name);
}

function pythonManifestPriority(name: string): number {
  if (name === "pyproject.toml") return 0;
  if (name === "Pipfile") return 1;
  if (name === "requirements.txt") return 2;
  return 3;
}

function detectPythonFrameworks(depNames: Set<string>): string[] {
  const frameworks = new Set<string>();
  for (const [dep, framework] of PYTHON_FRAMEWORK_DEPENDENCIES) {
    if (depNames.has(dep)) frameworks.add(framework);
  }
  return [...frameworks].sort();
}

function parsePythonDirectoryManifests(
  dir: string,
  files: Array<{ path: string; name: string; contents: string }>,
  dirLockfiles: string[],
): ParsedManifest {
  files.sort((a, b) => pythonManifestPriority(a.name) - pythonManifestPriority(b.name) || a.path.localeCompare(b.path));
  const primary = files[0];
  const managers = new Set<PackageManagerName>();
  for (const lockfile of dirLockfiles) {
    const manager = LOCKFILE_MANAGERS[basename(lockfile)];
    if (manager) managers.add(manager);
  }

  let name: string | null = null;
  let hasWorkspacesField = false;
  let hasWorkspaceContainer = false;
  const workspacePatterns: string[] = [];
  const scripts: Record<string, string> = {};
  const depNames = new Set<string>();

  for (const file of files) {
    if (file.name === "pyproject.toml") {
      const { sections, entries } = parsePythonToml(file.contents);
      for (const section of sections) {
        if (section === "tool.uv" || section.startsWith("tool.uv.")) managers.add("uv");
        if (section === "tool.poetry" || section.startsWith("tool.poetry.")) managers.add("poetry");
      }

      const project = entries.get("project");
      if (project) {
        const projName = project.get("name");
        if (!name && typeof projName === "string" && projName.trim()) name = projName.trim();
        const deps = project.get("dependencies");
        if (Array.isArray(deps)) {
          for (const spec of deps) {
            const depName = extractPep508Name(spec);
            if (depName) depNames.add(depName);
          }
        }
      }

      for (const [sectionName, sectionEntries] of entries) {
        if (sectionName === "project.optional-dependencies" || sectionName === "dependency-groups") {
          for (const val of sectionEntries.values()) {
            if (!Array.isArray(val)) continue;
            for (const spec of val) {
              const depName = extractPep508Name(spec);
              if (depName) depNames.add(depName);
            }
          }
        } else if (sectionName === "project.scripts" || sectionName === "tool.poetry.scripts") {
          for (const [scriptName, cmd] of sectionEntries) {
            if (scriptName.trim() && typeof cmd === "string" && !(scriptName in scripts)) {
              scripts[scriptName] = cmd;
            }
          }
        } else if (
          sectionName === "tool.poetry.dependencies" ||
          sectionName === "tool.poetry.dev-dependencies" ||
          /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(sectionName)
        ) {
          for (const depKey of sectionEntries.keys()) {
            const normalized = normalizePythonPackageName(depKey);
            if (normalized && normalized !== "python") depNames.add(normalized);
          }
        }
      }

      const poetry = entries.get("tool.poetry");
      if (poetry) {
        const poetryName = poetry.get("name");
        if (!name && typeof poetryName === "string" && poetryName.trim()) name = poetryName.trim();
      }

      const uvSection = entries.get("tool.uv");
      const uvDevDeps = uvSection?.get("dev-dependencies");
      if (Array.isArray(uvDevDeps)) {
        for (const spec of uvDevDeps) {
          const depName = extractPep508Name(spec);
          if (depName) depNames.add(depName);
        }
      }

      if (sections.has("tool.uv.workspace")) {
        hasWorkspacesField = true;
        hasWorkspaceContainer = true;
        const members = entries.get("tool.uv.workspace")?.get("members");
        if (Array.isArray(members)) {
          for (const member of members) {
            if (member.trim()) workspacePatterns.push(member.trim());
          }
        }
      }
    } else if (file.name === "Pipfile") {
      managers.add("pipenv");
      const { entries } = parsePythonToml(file.contents);
      for (const sectionName of ["packages", "dev-packages"]) {
        const section = entries.get(sectionName);
        if (!section) continue;
        for (const depKey of section.keys()) {
          const normalized = normalizePythonPackageName(depKey);
          if (normalized) depNames.add(normalized);
        }
      }
      const pipfileScripts = entries.get("scripts");
      if (pipfileScripts) {
        for (const [scriptName, cmd] of pipfileScripts) {
          if (scriptName.trim() && typeof cmd === "string" && !(scriptName in scripts)) {
            scripts[scriptName] = cmd;
          }
        }
      }
    } else {
      managers.add("pip");
      for (const depName of parseRequirementsTxt(file.contents)) {
        depNames.add(depName);
      }
    }
  }

  const sortedScripts: Record<string, string> = {};
  const scriptNames = Object.keys(scripts).filter((key) => key.trim().length > 0).sort();
  for (const key of scriptNames) sortedScripts[key] = scripts[key];

  return {
    ecosystem: "python",
    path: primary.path,
    directory: dir,
    name,
    packageManagerField: null,
    managerFromField: null,
    lockfiles: dirLockfiles,
    hasWorkspacesField,
    workspacePatterns,
    hasWorkspaceContainer,
    scriptNames,
    scripts: sortedScripts,
    frameworks: detectPythonFrameworks(depNames),
    managers,
  };
}

function isGoManifestName(name: string): boolean {
  return name === "go.mod" || name === "go.work";
}

function stripGoDirectiveComment(line: string): string {
  let quote: '"' | "`" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") return line.slice(0, i);
  }
  return line;
}

function unquoteGoToken(token: string): string {
  const trimmed = token.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("`") && trimmed.endsWith("`"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function normalizeGoUsePath(raw: string): string {
  const cleaned = unquoteGoToken(raw).trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  return cleaned || ".";
}

export function parseGoMod(contents: string): { name: string | null; requires: string[] } {
  let name: string | null = null;
  const requires: string[] = [];
  let inRequireBlock = false;

  for (const rawLine of contents.split(/\r?\n/)) {
    const clean = stripGoDirectiveComment(rawLine).trim();
    if (!clean) continue;

    if (inRequireBlock) {
      if (clean === ")") {
        inRequireBlock = false;
        continue;
      }
      const depMatch = clean.match(/^("(?:[^"\\]|\\.)*"|`[^`]*`|[^\s()]+)(?:\s|$)/);
      if (depMatch?.[1]) requires.push(unquoteGoToken(depMatch[1]));
      continue;
    }

    const modMatch = clean.match(/^module\s+("(?:[^"\\]|\\.)*"|`[^`]*`|\S+)$/);
    if (modMatch?.[1]) {
      const modName = unquoteGoToken(modMatch[1]).trim();
      if (modName) name = modName;
      continue;
    }

    if (/^require\s*\($/.test(clean)) {
      inRequireBlock = true;
      continue;
    }

    const inlineReqBlock = clean.match(/^require\s*\((.+)\)$/);
    if (inlineReqBlock?.[1]) {
      const depMatch = inlineReqBlock[1].trim().match(/^("(?:[^"\\]|\\.)*"|`[^`]*`|[^\s()]+)/);
      if (depMatch?.[1]) requires.push(unquoteGoToken(depMatch[1]));
      continue;
    }

    const singleReq = clean.match(/^require\s+("(?:[^"\\]|\\.)*"|`[^`]*`|\S+)(?:\s+\S+)?$/);
    if (singleReq?.[1]) {
      requires.push(unquoteGoToken(singleReq[1]));
    }
  }

  return { name, requires };
}

export function parseGoWork(contents: string): string[] {
  const uses: string[] = [];
  let inUseBlock = false;

  for (const rawLine of contents.split(/\r?\n/)) {
    const clean = stripGoDirectiveComment(rawLine).trim();
    if (!clean) continue;

    if (inUseBlock) {
      if (clean === ")") {
        inUseBlock = false;
        continue;
      }
      const tokenMatch = clean.match(/^("(?:[^"\\]|\\.)*"|`[^`]*`|[^\s()]+)/);
      if (tokenMatch?.[1]) uses.push(normalizeGoUsePath(tokenMatch[1]));
      continue;
    }

    if (/^use\s*\($/.test(clean)) {
      inUseBlock = true;
      continue;
    }

    const inlineUseBlock = clean.match(/^use\s*\((.+)\)$/);
    if (inlineUseBlock?.[1]) {
      for (const item of inlineUseBlock[1].trim().split(/\s+/)) {
        if (item) uses.push(normalizeGoUsePath(item));
      }
      continue;
    }

    const singleUse = clean.match(/^use\s+("(?:[^"\\]|\\.)*"|`[^`]*`|\S+)$/);
    if (singleUse?.[1]) {
      uses.push(normalizeGoUsePath(singleUse[1]));
    }
  }

  return uses;
}

function detectGoFrameworks(requires: Iterable<string>): string[] {
  const frameworks = new Set<string>();
  for (const dep of requires) {
    for (const [pattern, framework] of GO_FRAMEWORK_DEPENDENCIES) {
      if (pattern.test(dep)) frameworks.add(framework);
    }
  }
  return [...frameworks].sort();
}

function parseGoDirectoryManifests(
  dir: string,
  files: Array<{ path: string; name: string; contents: string }>,
  dirLockfiles: string[],
): ParsedManifest {
  files.sort((a, b) => (a.name === "go.mod" ? 0 : 1) - (b.name === "go.mod" ? 0 : 1) || a.path.localeCompare(b.path));
  const primary = files[0];
  const managers = new Set<PackageManagerName>(["go"]);
  for (const lockfile of dirLockfiles) {
    const manager = LOCKFILE_MANAGERS[basename(lockfile)];
    if (manager) managers.add(manager);
  }

  let name: string | null = null;
  let hasWorkspacesField = false;
  let hasWorkspaceContainer = false;
  const workspacePatterns: string[] = [];
  const requires: string[] = [];

  for (const file of files) {
    if (file.name === "go.mod") {
      const parsed = parseGoMod(file.contents);
      if (parsed.name) name = parsed.name;
      requires.push(...parsed.requires);
    } else if (file.name === "go.work") {
      hasWorkspacesField = true;
      hasWorkspaceContainer = true;
      for (const useDir of parseGoWork(file.contents)) {
        if (useDir && useDir !== "." && !workspacePatterns.includes(useDir)) {
          workspacePatterns.push(useDir);
        }
      }
    }
  }

  return {
    ecosystem: "go",
    path: primary.path,
    directory: dir,
    name,
    packageManagerField: null,
    managerFromField: null,
    lockfiles: dirLockfiles,
    hasWorkspacesField,
    workspacePatterns,
    hasWorkspaceContainer,
    scriptNames: [],
    scripts: {},
    frameworks: detectGoFrameworks(requires),
    managers,
  };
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
  const pythonManifestsByDir = new Map<string, Array<{ path: string; name: string; contents: string }>>();
  const goManifestsByDir = new Map<string, Array<{ path: string; name: string; contents: string }>>();

  for (const [path, contents] of [...input.manifests.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const name = basename(path);
    const dir = packageDir(path);
    if (isPythonManifestName(name)) {
      const group = pythonManifestsByDir.get(dir) ?? [];
      group.push({ path, name, contents });
      pythonManifestsByDir.set(dir, group);
      continue;
    }
    if (isGoManifestName(name)) {
      const group = goManifestsByDir.get(dir) ?? [];
      group.push({ path, name, contents });
      goManifestsByDir.set(dir, group);
      continue;
    }

    const dirLockfiles = (lockfilesByDir.get(dir) ?? []).filter((lock) => LOCKFILE_ECOSYSTEM[basename(lock)] === "node");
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

    const pkgName = typeof json.name === "string" && json.name.trim() ? json.name.trim() : null;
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
      ecosystem: "node",
      path,
      directory: dir,
      name: pkgName,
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

  for (const [dir, dirFiles] of [...pythonManifestsByDir.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const dirLockfiles = (lockfilesByDir.get(dir) ?? []).filter(
      (lock) => LOCKFILE_ECOSYSTEM[basename(lock)] === "python",
    );
    const pkg = parsePythonDirectoryManifests(dir, dirFiles, dirLockfiles);
    for (const manager of pkg.managers) globalManagers.add(manager);
    parsed.push(pkg);
  }

  for (const [dir, dirFiles] of [...goManifestsByDir.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const dirLockfiles = (lockfilesByDir.get(dir) ?? []).filter(
      (lock) => LOCKFILE_ECOSYSTEM[basename(lock)] === "go",
    );
    const pkg = parseGoDirectoryManifests(dir, dirFiles, dirLockfiles);
    for (const manager of pkg.managers) globalManagers.add(manager);
    parsed.push(pkg);
  }

  parsed.sort((a, b) => a.path.localeCompare(b.path));

  const packages: DiscoveredPackage[] = parsed.map((pkg) => {
    let role: DiscoveredPackage["workspaceRole"];
    const inheritedManagers = new Set<PackageManagerName>(pkg.managers);

    if (pkg.hasWorkspaceContainer) {
      role = "workspace-root";
    } else {
      const ancestors = parsed.filter((candidate) =>
        candidate.ecosystem === pkg.ecosystem &&
        candidate.path !== pkg.path &&
        relativeChild(candidate.directory, pkg.directory) !== undefined);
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

    const basePkg: DiscoveredPackage = {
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
    if (pkg.ecosystem !== "node") basePkg.ecosystem = pkg.ecosystem;
    return basePkg;
  });

  return {
    packageManagers: [...globalManagers].sort() as PackageManagerName[],
    packages,
  };
}
