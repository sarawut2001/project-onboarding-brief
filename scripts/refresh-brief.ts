import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { checkFreshness, collectBriefClaimsAndCommands } from "./check-freshness.js";
import { collectEvidence } from "./collect-repo.js";
import { createDiffBaseline, fromGitPath, toGitPath } from "./diff-citations.js";
import { mergeReportSections } from "./markdown-merge.js";
import { renderReport, verifyFinalReport } from "./render-report.js";
import { entryPoint, isMainModule, openRepository } from "./repository.js";
import {
  briefSchema,
  evidenceSchema,
  type Brief,
  type Citation,
  type Evidence,
  type FreshnessReport,
} from "./schema.js";

export interface PendingReviewItem {
  kind: "citation" | "command" | "structural";
  claimPath: string;
  message: string;
  citation?: Citation;
}

export interface RefreshBriefOptions {
  directory: string;
  oldEvidence: Evidence;
  oldBrief: Brief;
  newEvidence?: Evidence;
  outputPath?: string;
  applyShifts?: boolean;
  dryRun?: boolean;
  strict?: boolean;
  force?: boolean;
  includeJs?: boolean;
  includePy?: boolean;
  includeGo?: boolean;
}

export interface RefreshBriefResult {
  appliedShifts: Array<{
    claimPath: string;
    from: Citation;
    to: Citation;
    reason: string;
  }>;
  updatedExpectedTests: Array<{
    claimPath: string;
    from: string;
    to: string;
  }>;
  pendingReview: PendingReviewItem[];
  freshnessBefore: FreshnessReport;
  freshnessAfter: FreshnessReport;
  newEvidence: Evidence;
  updatedBrief: Brief;
  manualEditsDetected: boolean;
  sectionMerged: boolean;
  mergeConflicts: string[];
  canAutoRender: boolean;
  renderedMarkdown?: string;
}

function citationKey(claimPath: string, ref: Citation): string {
  return `${claimPath}|${ref.path}|${ref.startLine}|${ref.endLine}`;
}

function inspectExistingMarkdown(
  directory: string,
  oldEvidence: Evidence,
  oldBrief: Brief,
  outputPath: string | undefined,
): { exists: boolean; existing?: string; baseline?: string; manualEditsDetected: boolean } {
  if (!outputPath || !existsSync(outputPath)) {
    return { exists: false, manualEditsDetected: false };
  }
  const existing = readFileSync(outputPath, "utf8");
  try {
    const baseline = renderReport(directory, oldEvidence, oldBrief, outputPath, {
      allowOutdatedEvidence: true,
    });
    return {
      exists: true,
      existing,
      baseline,
      manualEditsDetected: existing !== baseline,
    };
  } catch {
    // If previous brief can no longer render safely against missing dirs/scripts, preserve existing Markdown by default.
    return { exists: true, existing, manualEditsDetected: true };
  }
}

function collectStructuralPending(freshness: FreshnessReport): PendingReviewItem[] {
  const pending: PendingReviewItem[] = [];
  const diff = freshness.evidenceDiff;
  if (freshness.structuralDrift.newTestFiles.length) {
    pending.push({
      kind: "structural",
      claimPath: "structuralDrift.newTestFiles",
      message: `Review new test files: ${freshness.structuralDrift.newTestFiles.join(", ")}`,
    });
  }
  if (!diff) return pending;

  for (const pkg of diff.changedPackages) {
    if (pkg.addedScripts.length || pkg.removedScripts.length) {
      pending.push({
        kind: "structural",
        claimPath: `packages[${pkg.path}]`,
        message: `Package scripts changed (+[${pkg.addedScripts.join(", ")}] -[${pkg.removedScripts.join(", ")}])`,
      });
    }
    if (pkg.changedScripts.length) {
      const desc = pkg.changedScripts
        .map((s) => `${s.name} (${JSON.stringify(s.before)} -> ${JSON.stringify(s.after)})`)
        .join(", ");
      pending.push({
        kind: "structural",
        claimPath: `packages[${pkg.path}].scripts`,
        message: `Package script body changed: ${desc}`,
      });
    }
  }
  for (const proxy of diff.addedProxies) {
    pending.push({
      kind: "structural",
      claimPath: "httpBoundaries.proxies",
      message: `Added ${proxy.framework} rule ${proxy.sourcePath} -> ${proxy.destination}`,
      citation: proxy.source,
    });
  }
  for (const proxy of diff.removedProxies) {
    pending.push({
      kind: "structural",
      claimPath: "httpBoundaries.proxies",
      message: `Removed ${proxy.framework} rule ${proxy.sourcePath} -> ${proxy.destination}`,
      citation: proxy.source,
    });
  }
  for (const route of diff.addedRoutes) {
    pending.push({
      kind: "structural",
      claimPath: "httpBoundaries.routes",
      message: `Added route ${route.method} ${route.path} (${route.framework})`,
      citation: route.source,
    });
  }
  for (const route of diff.removedRoutes) {
    pending.push({
      kind: "structural",
      claimPath: "httpBoundaries.routes",
      message: `Removed route ${route.method} ${route.path} (${route.framework})`,
      citation: route.source,
    });
  }
  return pending;
}

/** Deterministically apply byte-verified citation shifts & pure renames, and report remaining stale items. */
export function refreshBrief(options: RefreshBriefOptions): RefreshBriefResult {
  const includeJs = options.includeJs ?? true;
  const includePy = options.includePy ?? true;
  const includeGo = options.includeGo ?? true;
  const applyShifts = options.applyShifts ?? true;
  const newEvidence = options.newEvidence ?? collectEvidence(options.directory, {
    includeJs,
    includePy,
    includeGo,
    baseEvidence: options.oldEvidence,
  });

  const freshnessBefore = checkFreshness({
    directory: options.directory,
    evidence: options.oldEvidence,
    brief: options.oldBrief,
    includeJs,
    includePy,
    includeGo,
    newEvidence,
  });

  const updatedBrief = structuredClone(options.oldBrief);
  const appliedShifts: RefreshBriefResult["appliedShifts"] = [];
  const updatedExpectedTests: RefreshBriefResult["updatedExpectedTests"] = [];
  const appliedSlots = new Set<string>();

  if (applyShifts) {
    const shiftedMap = new Map<string, { to: Citation; reason: string }>();
    for (const entry of freshnessBefore.citations) {
      if (entry.status === "shifted" && entry.resolved) {
        shiftedMap.set(citationKey(entry.claimPath, entry.original), {
          to: entry.resolved,
          reason: entry.reason,
        });
      }
    }

    const { claims } = collectBriefClaimsAndCommands(updatedBrief);
    for (const { claimPath, evidence } of claims) {
      for (let i = 0; i < evidence.length; i++) {
        const hit = shiftedMap.get(citationKey(claimPath, evidence[i]));
        if (!hit) continue;
        appliedShifts.push({
          claimPath,
          from: evidence[i],
          to: hit.to,
          reason: hit.reason,
        });
        evidence[i] = hit.to;
        appliedSlots.add(`${claimPath}#${i}`);
      }
    }

    // Update expectedTests paths only when the test file underwent a 100%-identical Git rename.
    if (updatedBrief.firstTask && !options.oldEvidence.snapshot.dirty) {
      const { root, gitRoot } = openRepository(options.directory);
      const diffBaseline = createDiffBaseline(
        root,
        gitRoot,
        options.oldEvidence.snapshot.scope,
        options.oldEvidence.snapshot,
      );
      for (const [index, test] of updatedBrief.firstTask.tests.entries()) {
        const check = test.resultCheck;
        if (!check || check.kind === "summary" || !check.expectedTests) continue;
        for (const expected of check.expectedTests) {
          const oldGit = toGitPath(diffBaseline.scope, expected.path);
          const diffRec = diffBaseline.byOldPath.get(oldGit);
          if (!diffRec?.renamed || diffRec.hunks.length > 0) continue;
          const newRel = fromGitPath(diffBaseline.scope, diffRec.newPath);
          if (!newRel) continue;
          const oldFile = diffBaseline.readBaseFile(oldGit);
          const currFile = diffBaseline.readCurrentFile(newRel);
          if (oldFile && currFile && oldFile.sha256 === currFile.sha256) {
            updatedExpectedTests.push({
              claimPath: `firstTask.tests[${index}]`,
              from: expected.path,
              to: newRel,
            });
            expected.path = newRel;
          }
        }
      }
    }
  }

  const parsedUpdatedBrief = briefSchema.parse(updatedBrief);
  const checkNew = checkFreshness({
    directory: options.directory,
    evidence: newEvidence,
    brief: parsedUpdatedBrief,
    includeJs,
    includePy,
    includeGo,
    newEvidence,
  });

  // Preserve baseline drift status for any citation slot that was NOT repaired by applyShifts
  // so stale overlapping edits against oldEvidence cannot be hidden by re-indexing newEvidence.
  const beforeBySlot = new Map<string, FreshnessReport["citations"][number]>();
  const beforeCounts = new Map<string, number>();
  for (const item of freshnessBefore.citations) {
    const idx = beforeCounts.get(item.claimPath) ?? 0;
    beforeCounts.set(item.claimPath, idx + 1);
    beforeBySlot.set(`${item.claimPath}#${idx}`, item);
  }
  const afterCounts = new Map<string, number>();
  const mergedCitations = checkNew.citations.map((item) => {
    const idx = afterCounts.get(item.claimPath) ?? 0;
    afterCounts.set(item.claimPath, idx + 1);
    const slotKey = `${item.claimPath}#${idx}`;
    return appliedSlots.has(slotKey) ? item : (beforeBySlot.get(slotKey) ?? item);
  });

  const freshCitations = mergedCitations.filter((c) => c.status === "fresh").length;
  const shiftedCitations = mergedCitations.filter((c) => c.status === "shifted").length;
  const staleCitations = mergedCitations.filter((c) => c.status === "stale").length;
  const staleCommands = checkNew.commands.filter((c) => c.status === "stale").length;
  const overallStatus = staleCitations > 0 || staleCommands > 0
    ? "stale"
    : shiftedCitations > 0
      ? "shifted"
      : "fresh";

  const freshnessAfter: FreshnessReport = {
    ...checkNew,
    overallStatus,
    baselineSnapshot: options.oldEvidence.snapshot,
    summary: {
      freshCitations,
      shiftedCitations,
      staleCitations,
      staleCommands,
      structuralChanges: freshnessBefore.summary.structuralChanges,
    },
    citations: mergedCitations,
    structuralDrift: freshnessBefore.structuralDrift,
    evidenceDiff: freshnessBefore.evidenceDiff,
  };

  const pendingReview: PendingReviewItem[] = [];
  for (const item of freshnessAfter.citations) {
    if (item.status !== "fresh") {
      pendingReview.push({
        kind: "citation",
        claimPath: item.claimPath,
        message: `${item.reason} (${item.status})`,
        citation: item.original,
      });
    }
  }
  for (const cmd of freshnessAfter.commands) {
    if (cmd.status === "stale") {
      pendingReview.push({
        kind: "command",
        claimPath: cmd.claimPath,
        message: cmd.reasons.join("; "),
      });
    }
  }
  pendingReview.push(...collectStructuralPending(freshnessBefore));

  const markdownState = inspectExistingMarkdown(
    options.directory,
    options.oldEvidence,
    options.oldBrief,
    options.outputPath,
  );
  const canAutoRender = freshnessAfter.summary.staleCitations === 0 &&
    freshnessAfter.summary.staleCommands === 0 &&
    freshnessAfter.summary.shiftedCitations === 0;

  let renderedMarkdown: string | undefined;
  let sectionMerged = false;
  let mergeConflicts: string[] = [];

  if (options.outputPath && canAutoRender) {
    const candidateMarkdown = renderReport(
      options.directory,
      newEvidence,
      parsedUpdatedBrief,
      options.outputPath,
      { strict: options.strict },
    );
    verifyFinalReport(
      options.directory,
      newEvidence,
      parsedUpdatedBrief,
      options.outputPath,
      candidateMarkdown,
      { strict: options.strict },
    );

    if (!markdownState.manualEditsDetected || options.force) {
      renderedMarkdown = candidateMarkdown;
    } else if (markdownState.baseline === undefined || markdownState.existing === undefined) {
      mergeConflicts = ["Baseline ONBOARDING.md could not be reconstructed for safe section merge."];
    } else {
      const merge = mergeReportSections({
        oldMarkdown: markdownState.baseline,
        newMarkdown: candidateMarkdown,
        existingMarkdown: markdownState.existing,
      });
      if (merge.conflicts.length > 0 || !merge.mergedMarkdown) {
        mergeConflicts = merge.conflicts;
      } else {
        try {
          verifyFinalReport(
            options.directory,
            newEvidence,
            parsedUpdatedBrief,
            options.outputPath,
            merge.mergedMarkdown,
            { strict: options.strict },
          );
          renderedMarkdown = merge.mergedMarkdown;
          sectionMerged = true;
        } catch (error) {
          mergeConflicts = [error instanceof Error ? error.message : String(error)];
        }
      }
    }
  }

  return {
    appliedShifts,
    updatedExpectedTests,
    pendingReview,
    freshnessBefore,
    freshnessAfter,
    newEvidence,
    updatedBrief: parsedUpdatedBrief,
    manualEditsDetected: markdownState.manualEditsDetected,
    sectionMerged,
    mergeConflicts,
    canAutoRender,
    renderedMarkdown,
  };
}

export function formatRefreshSummary(
  result: RefreshBriefResult,
  options: { dryRun?: boolean; outputPath?: string },
): string {
  const lines = [
    `Refresh ${options.dryRun ? "(dry-run) " : ""}complete: ${result.freshnessBefore.overallStatus.toUpperCase()} -> ${result.freshnessAfter.overallStatus.toUpperCase()}`,
    `Applied citation shifts: ${result.appliedShifts.length} | Updated expectedTests: ${result.updatedExpectedTests.length} | Pending review items: ${result.pendingReview.length}`,
  ];
  if (result.appliedShifts.length) {
    lines.push("", "Applied shifts:");
    for (const shift of result.appliedShifts) {
      lines.push(`  - ${shift.claimPath}: ${shift.from.path}#L${shift.from.startLine}-L${shift.from.endLine} -> ${shift.to.path}#L${shift.to.startLine}-L${shift.to.endLine}`);
    }
  }
  if (options.outputPath) {
    if (result.renderedMarkdown && result.sectionMerged) {
      lines.push("", `Markdown re-render: section-merged into ${options.outputPath} (preserved manual edits).`);
    } else if (result.renderedMarkdown) {
      lines.push("", `Markdown re-render: ready for ${options.outputPath}`);
    } else if (result.mergeConflicts.length) {
      lines.push("", `WARNING: Manual edits conflicted in ${options.outputPath}; skipped overwrite (pass --force to overwrite):`);
      for (const conflict of result.mergeConflicts) lines.push(`  - ${conflict}`);
    } else if (result.manualEditsDetected) {
      lines.push("", `WARNING: Manual edits detected in ${options.outputPath}; skipped overwrite (pass --force to overwrite).`);
    } else {
      lines.push("", `Markdown re-render skipped: ${result.freshnessAfter.summary.staleCitations} stale citations and ${result.freshnessAfter.summary.staleCommands} stale commands require manual brief review.`);
    }
  }
  if (result.pendingReview.length) {
    lines.push("", "Items requiring review:");
    for (const item of result.pendingReview) {
      const ref = item.citation ? ` (${item.citation.path}#L${item.citation.startLine}-L${item.citation.endLine})` : "";
      lines.push(`  - [${item.kind}] ${item.claimPath}${ref}: ${item.message}`);
    }
  }
  return lines.join("\n");
}

function parseRefreshCli(args: string[]) {
  let dryRun = false;
  let strict = false;
  let force = false;
  let json = false;
  let includeJs = true;
  let includePy = true;
  let includeGo = true;
  let applyShifts = true;
  let outputPath: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--apply-shifts") applyShifts = true;
    else if (arg === "--no-apply-shifts") applyShifts = false;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--strict") strict = true;
    else if (arg === "--force") force = true;
    else if (arg === "--json") json = true;
    else if (arg === "--no-js") includeJs = false;
    else if (arg === "--no-py") includePy = false;
    else if (arg === "--no-go") includeGo = false;
    else if (arg === "--output") {
      const next = args[++i];
      if (!next) throw new Error("Missing path after --output");
      outputPath = next;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  const [directory, oldEvidencePath, oldBriefPath, newEvidencePath, newBriefPath, extra] = positional;
  if (!directory || !oldEvidencePath || !oldBriefPath || !newEvidencePath || !newBriefPath || extra) {
    throw new Error("Usage: npm run refresh -- <repo> <old-evidence.json> <old-brief.json> <new-evidence.json> <new-brief.json> [--output <ONBOARDING.md>] [--apply-shifts] [--dry-run] [--strict] [--force] [--json] [--no-js] [--no-py] [--no-go]");
  }
  return {
    directory,
    oldEvidencePath,
    oldBriefPath,
    newEvidencePath,
    newBriefPath,
    outputPath,
    applyShifts,
    dryRun,
    strict,
    force,
    json,
    includeJs,
    includePy,
    includeGo,
  };
}

if (isMainModule(import.meta.url)) {
  entryPoint(() => {
    const cli = parseRefreshCli(process.argv.slice(2));
    const oldEvidence = evidenceSchema.parse(JSON.parse(readFileSync(cli.oldEvidencePath, "utf8")));
    const oldBrief = briefSchema.parse(JSON.parse(readFileSync(cli.oldBriefPath, "utf8")));
    const result = refreshBrief({
      directory: cli.directory,
      oldEvidence,
      oldBrief,
      outputPath: cli.outputPath,
      applyShifts: cli.applyShifts,
      dryRun: cli.dryRun,
      strict: cli.strict,
      force: cli.force,
      includeJs: cli.includeJs,
      includePy: cli.includePy,
      includeGo: cli.includeGo,
    });

    if (!cli.dryRun) {
      mkdirSync(dirname(cli.newEvidencePath), { recursive: true });
      writeFileSync(cli.newEvidencePath, JSON.stringify(result.newEvidence, null, 2) + "\n");
      mkdirSync(dirname(cli.newBriefPath), { recursive: true });
      writeFileSync(cli.newBriefPath, JSON.stringify(result.updatedBrief, null, 2) + "\n");
      if (cli.outputPath && result.renderedMarkdown !== undefined) {
        mkdirSync(dirname(cli.outputPath), { recursive: true });
        writeFileSync(cli.outputPath, result.renderedMarkdown);
      }
    }

    if (cli.json) {
      console.log(JSON.stringify({
        dryRun: cli.dryRun,
        canAutoRender: result.canAutoRender,
        manualEditsDetected: result.manualEditsDetected,
        sectionMerged: result.sectionMerged,
        mergeConflicts: result.mergeConflicts,
        appliedShifts: result.appliedShifts,
        updatedExpectedTests: result.updatedExpectedTests,
        pendingReview: result.pendingReview,
        freshnessBefore: result.freshnessBefore.overallStatus,
        freshnessAfter: result.freshnessAfter.overallStatus,
      }, null, 2));
    } else {
      console.log(formatRefreshSummary(result, { dryRun: cli.dryRun, outputPath: cli.outputPath }));
    }
  });
}
