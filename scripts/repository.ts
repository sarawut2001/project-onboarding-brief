import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type { Evidence } from "./schema.js";

const maxFileBytes = 256 * 1024;

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["--no-optional-locks", "-C", root, ...args], {
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
}

export function openRepository(directory: string) {
  const root = realpathSync(directory);
  const files = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ".");
  const gitRoot = realpathSync(git(root, "rev-parse", "--show-toplevel").trimEnd());
  const snapshot: Evidence["snapshot"] = {
    branch: git(root, "branch", "--show-current").trimEnd() || null,
    commit: git(root, "rev-parse", "--revs-only", "HEAD").trimEnd() || null,
    scope: relative(gitRoot, root).split(sep).join("/") || ".",
    dirty: git(root, "-c", "status.relativePaths=true", "status", "--short", "-z",
      "--untracked-files=normal", "--", ".").length > 0,
  };
  return { root, snapshot, paths: [...new Set(files.split("\0").filter(Boolean))].sort() };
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
  const bytes = readFileSync(absolute);
  if (bytes.includes(0)) throw new Error("File is not plain text");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const lines = text.split(/\r\n|[\n\r\u2028\u2029]/);
  if (lines.at(-1) === "") lines.pop();
  return {
    text,
    lineCount: lines.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function entryPoint(main: () => void) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
