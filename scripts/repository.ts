import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { Evidence } from "./schema.js";

const maxFileBytes = 256 * 1024;

export function runGit(root: string, ...args: string[]): string {
  return execFileSync("git", ["--no-optional-locks", "-C", root, ...args], {
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
}

function repositoryRoot(directory: string): string {
  return realpathSync(runGit(directory, "rev-parse", "--show-toplevel").trimEnd());
}

function isWithin(root: string, target: string): boolean {
  const fromRoot = relative(root, target);
  return !isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`);
}

export function openRepository(directory: string) {
  const root = realpathSync(directory);
  const files = runGit(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ".");
  const gitRoot = repositoryRoot(root);
  const snapshot: Evidence["snapshot"] = {
    branch: runGit(root, "branch", "--show-current").trimEnd() || null,
    commit: runGit(root, "rev-parse", "--revs-only", "HEAD").trimEnd() || null,
    scope: relative(gitRoot, root).split(sep).join("/") || ".",
    dirty: runGit(root, "-c", "status.relativePaths=true", "status", "--short", "-z",
      "--untracked-files=normal", "--", ".").length > 0,
  };
  return { root, gitRoot, snapshot, paths: [...new Set(files.split("\0").filter(Boolean))].sort() };
}

export function validateCommandDirectory(root: string, gitRoot: string, cwd: string) {
  if (isAbsolute(cwd) || /^[a-z]:/i.test(cwd) || /[\\\u0000-\u001f]/.test(cwd)) {
    throw new Error(`Command working directory must be a relative path: ${cwd}`);
  }

  function checkBoundary(target: string) {
    if (!isWithin(gitRoot, target)) {
      throw new Error(`Command working directory is outside the Git repository: ${cwd}`);
    }
  }

  checkBoundary(resolve(root, cwd));
  let actual: string;
  try {
    actual = realpathSync.native(`${root}${sep}${cwd}`);
    if (!statSync(actual).isDirectory()) throw new Error("Not a directory");
  } catch {
    throw new Error(`Command working directory is missing or is not a directory: ${cwd}`);
  }
  checkBoundary(actual);
  if (repositoryRoot(actual) !== gitRoot) {
    throw new Error(`Command working directory belongs to a different Git working tree: ${cwd}`);
  }
  return actual;
}

export function startupFileStatus(gitRoot: string, path: string): "present" | "missing" | "unavailable" {
  const candidate = resolve(gitRoot, path);
  if (!isWithin(gitRoot, candidate)) return "unavailable";
  try {
    const actual = realpathSync.native(candidate);
    return isWithin(gitRoot, actual) && statSync(actual).isFile() ? "present" : "unavailable";
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      return "missing";
    }
    return "unavailable";
  }
}

export function splitTextLines(text: string): string[] {
  const lines = text.split(/\r\n|[\n\r\u2028\u2029]/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function decodePlainTextBuffer(bytes: Buffer) {
  if (bytes.length > maxFileBytes) throw new Error("File exceeds 256 KiB");
  if (bytes.includes(0)) throw new Error("File is not plain text");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const lines = splitTextLines(text);
  return {
    text,
    lines,
    lineCount: lines.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function readEvidenceFile(root: string, path: string) {
  if (path.split("/").some((part) => !part || part === "." || part === "..") ||
      /[\\\u0000-\u001f]/.test(path)) {
    throw new Error("Invalid evidence path");
  }

  const absolute = resolve(root, path);
  const info = lstatSync(absolute);
  if (!info.isFile() || realpathSync(absolute) !== absolute) {
    throw new Error("Expected a regular file without symlinks");
  }
  if (info.size > maxFileBytes) throw new Error("File exceeds 256 KiB");
  const { text, lineCount, sha256 } = decodePlainTextBuffer(readFileSync(absolute));
  return { text, lineCount, sha256 };
}

export function isMainModule(metaUrl: string): boolean {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === metaUrl;
  } catch {
    return false;
  }
}

export function entryPoint(main: () => void) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
