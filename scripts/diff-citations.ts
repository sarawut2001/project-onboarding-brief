import { execFileSync } from "node:child_process";
import { decodePlainTextBuffer, readEvidenceFile, runGit, splitTextLines } from "./repository.js";
import type { Citation, CitationDriftStatus, Evidence } from "./schema.js";

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

export interface FileDiffRecord {
  oldPath: string;
  newPath: string;
  renamed: boolean;
  deleted: boolean;
  added: boolean;
  isBinary: boolean;
  hunks: DiffHunk[];
}

export interface DiffBaseline {
  gitRoot: string;
  root: string;
  scope: string;
  baseCommit: string | null;
  baseDirty: boolean;
  commitAvailable: boolean;
  byOldPath: Map<string, FileDiffRecord>;
  byNewPath: Map<string, FileDiffRecord>;
  readBaseFile: (gitRelPath: string) => { lines: string[]; sha256: string } | undefined;
  readCurrentFile: (repoRelPath: string) => { lines: string[]; lineCount: number; sha256: string } | undefined;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function toGitPath(scope: string, repoRelPath: string): string {
  return scope === "." ? repoRelPath : `${scope}/${repoRelPath}`;
}

export function fromGitPath(scope: string, gitRelPath: string): string | null {
  if (scope === ".") return gitRelPath;
  const prefix = `${scope}/`;
  return gitRelPath.startsWith(prefix) ? gitRelPath.slice(prefix.length) : null;
}

export function commitExists(gitRoot: string, commit: string | null): boolean {
  if (!commit) return false;
  try {
    runGit(gitRoot, "cat-file", "-e", `${commit}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

/** Parse `git diff -U0 -M` output into per-file rename & hunk records. */
export function parseUnifiedDiff(diffOutput: string): FileDiffRecord[] {
  const records: FileDiffRecord[] = [];
  let current: FileDiffRecord | undefined;

  for (const line of diffOutput.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      if (current) records.push(current);
      const rest = line.slice("diff --git ".length);
      const splitMatch = rest.match(/^a\/(.+?) b\/(.+)$/);
      const oldPath = splitMatch ? splitMatch[1] : "";
      const newPath = splitMatch ? splitMatch[2] : "";
      current = {
        oldPath,
        newPath,
        renamed: false,
        deleted: false,
        added: false,
        isBinary: false,
        hunks: [],
      };
      continue;
    }
    if (!current) continue;

    if (line.startsWith("deleted file mode ")) {
      current.deleted = true;
    } else if (line.startsWith("new file mode ")) {
      current.added = true;
    } else if (line.startsWith("rename from ")) {
      current.oldPath = line.slice("rename from ".length);
      current.renamed = true;
    } else if (line.startsWith("rename to ")) {
      current.newPath = line.slice("rename to ".length);
      current.renamed = true;
    } else if (line.startsWith("--- a/")) {
      if (!current.renamed) current.oldPath = line.slice("--- a/".length);
    } else if (line.startsWith("+++ b/")) {
      if (!current.renamed) current.newPath = line.slice("+++ b/".length);
    } else if (line.startsWith("+++ /dev/null")) {
      current.deleted = true;
    } else if (line.startsWith("--- /dev/null")) {
      current.added = true;
    } else if (line.startsWith("Binary files ")) {
      current.isBinary = true;
    } else if (line.startsWith("@@ ")) {
      const match = line.match(HUNK_HEADER);
      if (match) {
        current.hunks.push({
          oldStart: Number(match[1]),
          oldCount: match[2] === undefined ? 1 : Number(match[2]),
          newStart: Number(match[3]),
          newCount: match[4] === undefined ? 1 : Number(match[4]),
        });
      }
    }
  }
  if (current) records.push(current);
  return records;
}

/** Build a cached Git diff and content verifier from a baseline snapshot. */
export function createDiffBaseline(
  root: string,
  gitRoot: string,
  scope: string,
  baselineSnapshot: Evidence["snapshot"],
): DiffBaseline {
  const baseCommit = baselineSnapshot.commit;
  const available = !baselineSnapshot.dirty && commitExists(gitRoot, baseCommit);
  const byOldPath = new Map<string, FileDiffRecord>();
  const byNewPath = new Map<string, FileDiffRecord>();

  if (available && baseCommit) {
    const rawDiff = runGit(
      gitRoot,
      "-c",
      "diff.noprefix=false",
      "-c",
      "core.quotePath=false",
      "diff",
      "-U0",
      "-M",
      baseCommit,
      "--",
    );
    for (const record of parseUnifiedDiff(rawDiff)) {
      if (record.oldPath && !record.added) byOldPath.set(record.oldPath, record);
      if (record.newPath && !record.deleted) byNewPath.set(record.newPath, record);
    }
  }

  const baseCache = new Map<string, { lines: string[]; sha256: string } | null>();
  const currentCache = new Map<string, { lines: string[]; lineCount: number; sha256: string } | null>();

  const readBaseFile = (gitRelPath: string) => {
    if (!available || !baseCommit) return undefined;
    if (!baseCache.has(gitRelPath)) {
      try {
        const bytes = execFileSync(
          "git",
          ["--no-optional-locks", "-C", gitRoot, "show", `${baseCommit}:${gitRelPath}`],
          { maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
        );
        const decoded = decodePlainTextBuffer(bytes);
        baseCache.set(gitRelPath, { lines: decoded.lines, sha256: decoded.sha256 });
      } catch {
        baseCache.set(gitRelPath, null);
      }
    }
    return baseCache.get(gitRelPath) ?? undefined;
  };

  const readCurrentFile = (repoRelPath: string) => {
    if (!currentCache.has(repoRelPath)) {
      try {
        const read = readEvidenceFile(root, repoRelPath);
        currentCache.set(repoRelPath, {
          lines: splitTextLines(read.text),
          lineCount: read.lineCount,
          sha256: read.sha256,
        });
      } catch {
        currentCache.set(repoRelPath, null);
      }
    }
    return currentCache.get(repoRelPath) ?? undefined;
  };

  return {
    gitRoot,
    root,
    scope,
    baseCommit,
    baseDirty: baselineSnapshot.dirty,
    commitAvailable: available,
    byOldPath,
    byNewPath,
    readBaseFile,
    readCurrentFile,
  };
}

export interface CitationEvaluation {
  status: CitationDriftStatus;
  resolved: Citation | null;
  reason: string;
  evidenceOutdated: boolean;
}

/**
 * Evaluate whether a citation is fresh, shifted (with byte-identical line proof), or stale.
 * Optionally enforces baseline SHA-256 verification when an evidence inventory record is provided.
 */
export function evaluateCitationDrift(
  ref: Citation,
  baseline: DiffBaseline,
  recordedFile?: Evidence["files"][number],
): CitationEvaluation {
  if (recordedFile && ref.endLine > recordedFile.lineCount) {
    return {
      status: "stale",
      resolved: null,
      reason: `Citation exceeds baseline inventory line count (${ref.endLine} > ${recordedFile.lineCount})`,
      evidenceOutdated: true,
    };
  }

  const currentSamePath = baseline.readCurrentFile(ref.path);
  if (recordedFile && currentSamePath && currentSamePath.sha256 === recordedFile.sha256) {
    if (ref.endLine > currentSamePath.lineCount) {
      return {
        status: "stale",
        resolved: null,
        reason: `Citation exceeds file line count (${ref.endLine} > ${currentSamePath.lineCount})`,
        evidenceOutdated: false,
      };
    }
    return {
      status: "fresh",
      resolved: ref,
      reason: "File hash matches baseline evidence",
      evidenceOutdated: false,
    };
  }

  if (baseline.baseDirty) {
    return {
      status: "stale",
      resolved: null,
      reason: currentSamePath
        ? "File changed after a dirty baseline snapshot; line shifts are disabled"
        : "Cited file is missing or unreadable after a dirty baseline snapshot",
      evidenceOutdated: true,
    };
  }

  if (!baseline.commitAvailable) {
    return {
      status: "stale",
      resolved: null,
      reason: "Baseline commit is unavailable in Git; cannot verify diff",
      evidenceOutdated: true,
    };
  }

  const oldGitPath = toGitPath(baseline.scope, ref.path);
  const diffRecord = baseline.byOldPath.get(oldGitPath);

  if (!diffRecord) {
    if (recordedFile && !currentSamePath) {
      return {
        status: "stale",
        resolved: null,
        reason: "Cited file is missing or unreadable in the working tree",
        evidenceOutdated: true,
      };
    }
    if (!recordedFile && currentSamePath) {
      if (ref.endLine > currentSamePath.lineCount) {
        return {
          status: "stale",
          resolved: null,
          reason: `Citation exceeds file line count (${ref.endLine} > ${currentSamePath.lineCount})`,
          evidenceOutdated: false,
        };
      }
      return {
        status: "fresh",
        resolved: ref,
        reason: "File unchanged since baseline commit",
        evidenceOutdated: false,
      };
    }
    return {
      status: "stale",
      resolved: null,
      reason: "File contents differ from baseline inventory without a matching Git diff",
      evidenceOutdated: true,
    };
  }

  if (diffRecord.deleted) {
    return {
      status: "stale",
      resolved: null,
      reason: "Cited file was deleted or replaced",
      evidenceOutdated: true,
    };
  }
  if (diffRecord.isBinary) {
    return {
      status: "stale",
      resolved: null,
      reason: "Cited file became binary",
      evidenceOutdated: true,
    };
  }

  const newRelPath = fromGitPath(baseline.scope, diffRecord.newPath);
  if (newRelPath === null) {
    return {
      status: "stale",
      resolved: null,
      reason: `Cited file moved outside the analyzed scope (${diffRecord.newPath})`,
      evidenceOutdated: true,
    };
  }

  const baseFile = baseline.readBaseFile(oldGitPath);
  if (!baseFile || (recordedFile && baseFile.sha256 !== recordedFile.sha256)) {
    return {
      status: "stale",
      resolved: null,
      reason: "Baseline Git object does not match recorded evidence digest",
      evidenceOutdated: true,
    };
  }

  if (ref.endLine > baseFile.lines.length) {
    return {
      status: "stale",
      resolved: null,
      reason: `Citation exceeds baseline file line count (${ref.endLine} > ${baseFile.lines.length})`,
      evidenceOutdated: true,
    };
  }

  let delta = 0;
  for (const hunk of diffRecord.hunks) {
    if (hunk.oldCount === 0) {
      if (hunk.oldStart < ref.startLine) {
        delta += hunk.newCount;
      } else if (hunk.oldStart < ref.endLine) {
        return {
          status: "stale",
          resolved: null,
          reason: "Diff insertion splits the cited line range",
          evidenceOutdated: true,
        };
      }
    } else {
      const hunkEnd = hunk.oldStart + hunk.oldCount - 1;
      if (hunkEnd < ref.startLine) {
        delta += hunk.newCount - hunk.oldCount;
      } else if (hunk.oldStart <= ref.endLine) {
        return {
          status: "stale",
          resolved: null,
          reason: "Diff edits overlap the cited line range",
          evidenceOutdated: true,
        };
      }
    }
  }

  const targetFile = baseline.readCurrentFile(newRelPath);
  if (!targetFile) {
    return {
      status: "stale",
      resolved: null,
      reason: `Target file is unreadable or excluded: ${newRelPath}`,
      evidenceOutdated: true,
    };
  }

  const newStart = ref.startLine + delta;
  const newEnd = ref.endLine + delta;
  if (newStart < 1 || newEnd > targetFile.lineCount) {
    return {
      status: "stale",
      resolved: null,
      reason: "Shifted line range falls outside current file bounds",
      evidenceOutdated: true,
    };
  }

  const oldSlice = baseFile.lines.slice(ref.startLine - 1, ref.endLine);
  const newSlice = targetFile.lines.slice(newStart - 1, newEnd);
  if (oldSlice.length !== newSlice.length || oldSlice.some((line, idx) => line !== newSlice[idx])) {
    return {
      status: "stale",
      resolved: null,
      reason: "Cited lines no longer match baseline text byte-for-byte",
      evidenceOutdated: true,
    };
  }

  const resolved: Citation = { path: newRelPath, startLine: newStart, endLine: newEnd };
  if (newRelPath === ref.path && delta === 0) {
    return {
      status: "fresh",
      resolved,
      reason: "File changed outside cited range; cited lines match identically",
      evidenceOutdated: true,
    };
  }

  const shiftLabel = delta > 0 ? `+${delta}` : `${delta}`;
  const reason = diffRecord.renamed && delta !== 0
    ? `File renamed to ${newRelPath} and cited lines shifted by ${shiftLabel}`
    : diffRecord.renamed
      ? `File renamed to ${newRelPath} with identical cited lines`
      : `Cited lines shifted by ${shiftLabel} with identical text`;
  return {
    status: "shifted",
    resolved,
    reason,
    evidenceOutdated: true,
  };
}
