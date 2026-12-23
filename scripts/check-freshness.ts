import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { classifyRepoFile, collectEvidence, type ClassifyOptions } from "./collect-repo.js";
import {
  assertDeclaredScript,
  declaredScriptCalls,
  inspectCommandSafety,
  readPackageScripts,
  validateCommandSafetyDeclaration,
} from "./command-safety.js";
import {
  createDiffBaseline,
  evaluateCitationDrift,
  fromGitPath,
  type DiffBaseline,
} from "./diff-citations.js";
import { diffEvidence } from "./diff-evidence.js";
import { markdownBlocks } from "./render-report.js";
import { entryPoint, isMainModule, openRepository, validateCommandDirectory } from "./repository.js";
import {
  briefSchema,
  evidenceSchema,
  freshnessReportSchema,
  type Brief,
  type Citation,
  type CitationDrift,
  type CitationDriftStatus,
  type CommandDrift,
  type Evidence,
  type FreshnessReport,
  type MarkdownLinkDrift,
  type StructuralDrift,
} from "./schema.js";

type BriefCommand =
  | NonNullable<Brief["localSetup"]>["steps"][number]
  | NonNullable<Brief["localSetup"]>["verification"]
  | NonNullable<Brief["firstTask"]>["tests"][number];

interface ClaimEntry {
  claimPath: string;
  evidence: Citation[];
}

interface CommandEntry {
  claimPath: string;
  item: NonNullable<BriefCommand>;
}

function unescapeMarkdown(text: string): string {
  return text.replace(/\\([\\`*_\[\]<>|])/g, "$1");
}

function formatRange(ref: Citation): string {
  return ref.startLine === ref.endLine ? `#L${ref.startLine}` : `#L${ref.startLine}-L${ref.endLine}`;
}

export function collectBriefClaimsAndCommands(brief: Brief): {
  claims: ClaimEntry[];
  commands: CommandEntry[];
} {
  const claims: ClaimEntry[] = [];
  const commands: CommandEntry[] = [];

  const addClaim = (claimPath: string, evidence: Citation[]) => {
    claims.push({ claimPath, evidence });
  };
  const addCommand = (claimPath: string, item: NonNullable<BriefCommand>) => {
    addClaim(claimPath, item.evidence);
    commands.push({ claimPath, item });
    if ("requirements" in item && item.requirements) {
      item.requirements.forEach((req, idx) => addClaim(`${claimPath}.requirements[${idx}]`, req.evidence));
    }
  };

  addClaim("overview", brief.overview.evidence);
  brief.stack.forEach((item, i) => addClaim(`stack[${i}]`, item.evidence));

  if (brief.localSetup) {
    brief.localSetup.prerequisites.forEach((item, i) =>
      addClaim(`localSetup.prerequisites[${i}]`, item.evidence));
    brief.localSetup.steps.forEach((step, i) => addCommand(`localSetup.steps[${i}]`, step));
    if (brief.localSetup.verification) {
      addCommand("localSetup.verification", brief.localSetup.verification);
    }
  }

  if (brief.firstTask) {
    brief.firstTask.files.forEach((item, i) => addClaim(`firstTask.files[${i}]`, item.evidence));
    brief.firstTask.criteria.forEach((item, i) => addClaim(`firstTask.criteria[${i}]`, item.evidence));
    brief.firstTask.tests.forEach((test, i) => addCommand(`firstTask.tests[${i}]`, test));
  }

  brief.components.forEach((item, i) => addClaim(`components[${i}]`, item.evidence));
  brief.connections.forEach((item, i) => addClaim(`connections[${i}]`, item.evidence));
  brief.flow.steps.forEach((item, i) => addClaim(`flow.steps[${i}]`, item.evidence));
  if (brief.flow.failure) addClaim("flow.failure", brief.flow.failure.evidence);
  brief.rules.forEach((item, i) => addClaim(`rules[${i}]`, item.evidence));
  brief.features.forEach((feat, i) => {
    addClaim(`features[${i}].code`, feat.code.evidence);
    if (feat.tests) addClaim(`features[${i}].tests`, feat.tests.evidence);
  });
  brief.firstReads.forEach((item, i) => addClaim(`firstReads[${i}]`, item.evidence));

  return { claims, commands };
}

function commandText(item: NonNullable<BriefCommand>): string {
  if (typeof item.command === "string") return item.command;
  const args = item.command.args.length ? ` -- ${item.command.args.join(" ")}` : "";
  return `npm run ${item.command.name}${args}`;
}

function checkBriefCommands(
  commands: CommandEntry[],
  brief: Brief,
  root: string,
  gitRoot: string,
  baseline: DiffBaseline,
  classifyOptions: ClassifyOptions,
): CommandDrift[] {
  const results: CommandDrift[] = [];
  const strict = brief.formatVersion === 3;

  for (const { claimPath, item } of commands) {
    const renderedCmd = commandText(item);
    const reasons: string[] = [];
    let cwdAbs: string | undefined;

    try {
      cwdAbs = validateCommandDirectory(root, gitRoot, item.cwd);
    } catch (error) {
      reasons.push(error instanceof Error ? error.message : String(error));
    }

    if (cwdAbs) {
      const resolvedBodies: string[] = [];
      if (typeof item.command === "string") {
        let packageScripts: ReturnType<typeof readPackageScripts>;
        for (const call of declaredScriptCalls(item.command)) {
          try {
            packageScripts ??= readPackageScripts(cwdAbs, gitRoot, true);
          } catch (error) {
            reasons.push(error instanceof Error ? error.message : String(error));
            break;
          }
          if (!packageScripts) continue;
          try {
            assertDeclaredScript(packageScripts.manifestPath, packageScripts.scripts, call.name, call.runner);
            const body = packageScripts.scripts?.[call.name];
            if (typeof body === "string" && body.trim()) resolvedBodies.push(body);
          } catch (error) {
            reasons.push(error instanceof Error ? error.message : String(error));
          }
        }
      } else {
        try {
          const packageScripts = readPackageScripts(cwdAbs, gitRoot, false)!;
          assertDeclaredScript(packageScripts.manifestPath, packageScripts.scripts, item.command.name, "npm");
          const body = packageScripts.scripts?.[item.command.name];
          if (typeof body === "string" && body.trim()) resolvedBodies.push(body);
        } catch (error) {
          reasons.push(error instanceof Error ? error.message : String(error));
        }
      }

      try {
        const assessment = inspectCommandSafety(renderedCmd, resolvedBodies);
        validateCommandSafetyDeclaration(renderedCmd, item, assessment, { strict });
      } catch (error) {
        reasons.push(error instanceof Error ? error.message : String(error));
      }
    }

    if ("resultCheck" in item && item.resultCheck && item.resultCheck.kind !== "summary") {
      for (const expected of item.resultCheck.expectedTests ?? []) {
        const current = baseline.readCurrentFile(expected.path);
        if (!current) {
          const gitOldPath = baseline.scope === "." ? expected.path : `${baseline.scope}/${expected.path}`;
          const rename = baseline.byOldPath.get(gitOldPath);
          const renamedTo = rename?.renamed ? fromGitPath(baseline.scope, rename.newPath) : null;
          reasons.push(
            renamedTo
              ? `Expected test file ${expected.path} moved to ${renamedTo}; update expectedTests`
              : `Expected test file is missing or unreadable: ${expected.path}`,
          );
        } else if (classifyRepoFile(expected.path, classifyOptions) === undefined &&
            classifyRepoFile(expected.path, true) !== undefined) {
          reasons.push(`Expected test file ${expected.path} is excluded by active collector language filters`);
        }
      }
    }

    results.push({
      claimPath,
      command: renderedCmd,
      cwd: item.cwd,
      status: reasons.length ? "stale" : "fresh",
      reasons,
    });
  }

  return results;
}

function computeStructuralDrift(
  evidence: Evidence,
  currentPaths: string[],
  baseline: DiffBaseline,
  classifyOptions: ClassifyOptions,
): StructuralDrift {
  const oldFiles = new Map(evidence.files.map((file) => [file.path, file]));
  const skippedPaths = new Set(evidence.skipped.map((item) => item.path));
  const currentSet = new Set(currentPaths);

  const renamedFiles: StructuralDrift["renamedFiles"] = [];
  const renameFrom = new Set<string>();
  const renameTo = new Set<string>();

  for (const record of baseline.byOldPath.values()) {
    if (!record.renamed) continue;
    const from = fromGitPath(baseline.scope, record.oldPath);
    const to = fromGitPath(baseline.scope, record.newPath);
    if (from && to && oldFiles.has(from) && currentSet.has(to)) {
      renamedFiles.push({ from, to });
      renameFrom.add(from);
      renameTo.add(to);
    }
  }
  renamedFiles.sort((a, b) => a.from.localeCompare(b.from));

  const addedFiles: string[] = [];
  const modifiedFiles: string[] = [];
  for (const filePath of currentPaths) {
    const kind = classifyRepoFile(filePath, classifyOptions);
    if (!kind) continue;
    const oldFile = oldFiles.get(filePath);
    if (!oldFile) {
      if (!renameTo.has(filePath) && !skippedPaths.has(filePath)) addedFiles.push(filePath);
      continue;
    }
    const current = baseline.readCurrentFile(filePath);
    if (!current || current.sha256 !== oldFile.sha256) {
      modifiedFiles.push(filePath);
    }
  }

  const removedFiles: string[] = [];
  for (const filePath of oldFiles.keys()) {
    if (!currentSet.has(filePath) && !renameFrom.has(filePath)) {
      removedFiles.push(filePath);
    }
  }

  const newTestFiles = addedFiles.filter((filePath) => classifyRepoFile(filePath, classifyOptions) === "test");
  const touched = [
    ...addedFiles,
    ...removedFiles,
    ...modifiedFiles,
    ...renamedFiles.map((item) => item.to),
  ];
  const uniqueSorted = (items: string[]) => [...new Set(items)].sort();
  const changedManifests = uniqueSorted(touched.filter((p) => classifyRepoFile(p, classifyOptions) === "manifest"));
  const changedConfigs = uniqueSorted(touched.filter((p) => classifyRepoFile(p, classifyOptions) === "config"));

  return {
    addedFiles: addedFiles.sort(),
    removedFiles: removedFiles.sort(),
    modifiedFiles: modifiedFiles.sort(),
    renamedFiles,
    newTestFiles: newTestFiles.sort(),
    changedManifests,
    changedConfigs,
  };
}

function parseMarkdownDocument(
  markdownPath: string,
  root: string,
  markdownText: string,
  defaultScope: string,
) {
  const lines = markdownText.split(/\r?\n/);
  const enHeader = /^Scope \*\*(.+?)\*\* · Branch \*\*(.+?)\*\* · HEAD `([^`]+)`$/m.exec(markdownText);
  const thHeader = /^ขอบเขต \*\*(.+?)\*\* · Branch \*\*(.+?)\*\* · HEAD `([^`]+)`$/m.exec(markdownText);
  const header = enHeader ?? thHeader;

  let baselineSnapshot: Evidence["snapshot"];
  let headerMissing = false;
  if (!header) {
    headerMissing = true;
    baselineSnapshot = { branch: null, commit: null, scope: defaultScope, dirty: true };
  } else {
    const scope = unescapeMarkdown(header[1]);
    const rawBranch = unescapeMarkdown(header[2]);
    const rawCommit = header[3].trim();
    const branch = rawBranch === "detached" ? null : rawBranch;
    const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(rawCommit) ? rawCommit : null;
    const dirty = markdownText.includes("The analysis covers the working tree, including changes outside HEAD within this scope.") ||
      markdownText.includes("รายงานอ้างอิงไฟล์ในเครื่อง รวมการแก้ไขในขอบเขตนี้ที่ยังไม่ได้ commit");
    baselineSnapshot = { branch, commit, scope, dirty };
  }

  const links: Array<{
    section: string;
    label: string;
    rawTarget: string;
    repoRelPath: string | null;
    startLine: number;
    endLine: number;
    errorReason?: string;
  }> = [];

  const mdDir = dirname(realpathSync(resolve(markdownPath)));
  let section = "(header)";
  const linkPattern = /\[([^\]]+)\]\(([^)\s]+)#L(\d+)(?:-L(\d+))?\)/g;

  for (const block of markdownBlocks(lines)) {
    if (block.kind === "fence") continue;
    const trimmed = block.text.trim();
    const heading = trimmed.match(/^##\s+(.+)$/);
    if (heading) {
      section = heading[1].trim();
      continue;
    }
    for (const match of block.text.matchAll(linkPattern)) {
      const [, labelText, rawHref, sLine, eLine] = match;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawHref) || rawHref.startsWith("mailto:")) continue;
      const startLine = Number(sLine);
      const endLine = eLine ? Number(eLine) : startLine;
      let decodedHref = rawHref;
      try {
        decodedHref = decodeURIComponent(rawHref);
      } catch {
        // Keep raw href when malformed percent-encoding appears.
      }
      const absTarget = resolve(mdDir, decodedHref);
      const rel = relative(root, absTarget).split(sep).join("/");
      const inScope = Boolean(rel) && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`../`);
      links.push({
        section,
        label: labelText,
        rawTarget: `${rawHref}${eLine ? `#L${sLine}-L${eLine}` : `#L${sLine}`}`,
        repoRelPath: inScope ? rel : null,
        startLine,
        endLine,
        ...(inScope ? {} : { errorReason: "Link target resolves outside analyzed repository scope" }),
      });
    }
  }

  return { baselineSnapshot, headerMissing, links };
}

function summarizeStructuralCount(drift: StructuralDrift): number {
  return drift.addedFiles.length +
    drift.removedFiles.length +
    drift.modifiedFiles.length +
    drift.renamedFiles.length;
}

/** Check freshness of brief citations, commands, and structural repo state against HEAD/working tree. */
export function checkFreshness(input: {
  directory: string;
  evidence: Evidence;
  brief: Brief;
  markdownPath?: string;
  includeJs?: boolean;
  includePy?: boolean;
  includeGo?: boolean;
  newEvidence?: Evidence;
}): FreshnessReport {
  const includeJs = input.includeJs ?? true;
  const includePy = input.includePy ?? true;
  const includeGo = input.includeGo ?? true;
  const classifyOptions: ClassifyOptions = { includeJs, includePy, includeGo };
  const { root, gitRoot, snapshot: currentSnapshot, paths: currentPaths } = openRepository(input.directory);
  const files = new Map(input.evidence.files.map((file) => [file.path, file]));
  const baseline = createDiffBaseline(root, gitRoot, input.evidence.snapshot.scope, input.evidence.snapshot);
  const { claims, commands } = collectBriefClaimsAndCommands(input.brief);

  const citations: CitationDrift[] = [];
  for (const { claimPath, evidence } of claims) {
    for (const ref of evidence) {
      const evaluated = evaluateCitationDrift(ref, baseline, files.get(ref.path));
      citations.push({
        claimPath,
        status: evaluated.status,
        original: ref,
        resolved: evaluated.resolved,
        reason: evaluated.reason,
        evidenceOutdated: evaluated.evidenceOutdated,
      });
    }
  }

  const commandResults = checkBriefCommands(commands, input.brief, root, gitRoot, baseline, classifyOptions);
  const structuralDrift = computeStructuralDrift(input.evidence, currentPaths, baseline, classifyOptions);
  const latestEvidence = input.newEvidence ?? collectEvidence(input.directory, {
    includeJs,
    includePy,
    includeGo,
    baseEvidence: input.evidence,
  });
  const evidenceDiff = diffEvidence(input.evidence, latestEvidence);

  let markdownLinks: MarkdownLinkDrift[] | undefined;
  let markdownHeaderStale: boolean | undefined;
  const notices: string[] = [];

  if (input.evidence.snapshot.dirty) {
    notices.push("Baseline evidence came from a dirty working tree; edited files cannot be auto-shifted.");
  }
  if (input.evidence.snapshot.scope !== currentSnapshot.scope) {
    notices.push(`Scope mismatch: evidence recorded "${input.evidence.snapshot.scope}", current directory is "${currentSnapshot.scope}".`);
  }
  if (input.evidence.snapshot.commit !== currentSnapshot.commit || input.evidence.snapshot.dirty !== currentSnapshot.dirty) {
    notices.push(`Repository snapshot moved from HEAD ${input.evidence.snapshot.commit ?? "unborn"} (dirty=${input.evidence.snapshot.dirty}) to ${currentSnapshot.commit ?? "unborn"} (dirty=${currentSnapshot.dirty}).`);
  }
  if (structuralDrift.newTestFiles.length) {
    notices.push(`New test files in scope (${structuralDrift.newTestFiles.length}): ${structuralDrift.newTestFiles.slice(0, 5).join(", ")}`);
  }
  if (structuralDrift.changedManifests.length || structuralDrift.changedConfigs.length) {
    const items = [...structuralDrift.changedManifests, ...structuralDrift.changedConfigs];
    notices.push(`Changed manifests or configs (${items.length}): ${items.slice(0, 5).join(", ")}`);
  }
  if (evidenceDiff.addedRoutes.length || evidenceDiff.removedRoutes.length) {
    const added = evidenceDiff.addedRoutes.slice(0, 3).map((r) => `+${r.method} ${r.path}`);
    const removed = evidenceDiff.removedRoutes.slice(0, 3).map((r) => `-${r.method} ${r.path}`);
    notices.push(`HTTP routes changed (+${evidenceDiff.addedRoutes.length}/-${evidenceDiff.removedRoutes.length}): ${[...added, ...removed].join(", ")}`);
  }
  if (evidenceDiff.addedProxies.length || evidenceDiff.removedProxies.length) {
    notices.push(`Proxy/rewrite rules changed (+${evidenceDiff.addedProxies.length}/-${evidenceDiff.removedProxies.length}).`);
  }
  if (evidenceDiff.addedPrefixes.length || evidenceDiff.removedPrefixes.length) {
    notices.push(`App prefix/mount rules changed (+${evidenceDiff.addedPrefixes.length}/-${evidenceDiff.removedPrefixes.length}).`);
  }
  for (const pkg of evidenceDiff.changedPackages) {
    if (pkg.addedScripts.length || pkg.removedScripts.length) {
      notices.push(`Package scripts changed in ${pkg.path}: +[${pkg.addedScripts.join(", ")}] -[${pkg.removedScripts.join(", ")}]`);
    }
    if (pkg.changedScripts.length) {
      notices.push(`Package scripts modified in ${pkg.path}: ${pkg.changedScripts.map((s) => s.name).join(", ")}`);
    }
  }

  if (input.markdownPath) {
    const mdText = readFileSync(input.markdownPath, "utf8");
    const parsedMd = parseMarkdownDocument(input.markdownPath, root, mdText, currentSnapshot.scope);
    markdownHeaderStale = parsedMd.headerMissing ||
      parsedMd.baselineSnapshot.commit !== currentSnapshot.commit ||
      parsedMd.baselineSnapshot.dirty !== currentSnapshot.dirty ||
      parsedMd.baselineSnapshot.scope !== currentSnapshot.scope;
    markdownLinks = evaluateMarkdownLinkList(parsedMd.links, baseline);
    if (parsedMd.headerMissing) {
      notices.push("Provided Markdown file is missing a generated snapshot header.");
    } else if (markdownHeaderStale) {
      notices.push("Provided Markdown snapshot header is behind the current Git snapshot.");
    }
  }

  const freshCitations = citations.filter((item) => item.status === "fresh").length;
  const shiftedCitations = citations.filter((item) => item.status === "shifted").length;
  const staleCitations = citations.filter((item) => item.status === "stale").length +
    (markdownLinks?.filter((item) => item.status === "stale").length ?? 0);
  const staleCommands = commandResults.filter((item) => item.status === "stale").length;
  const structuralChanges = summarizeStructuralCount(structuralDrift);

  const hasMdShift = markdownLinks?.some((item) => item.status === "shifted") ?? false;
  const overallStatus: CitationDriftStatus = staleCitations > 0 || staleCommands > 0
    ? "stale"
    : shiftedCitations > 0 || hasMdShift
      ? "shifted"
      : "fresh";

  return freshnessReportSchema.parse({
    mode: "brief",
    overallStatus,
    baselineSnapshot: input.evidence.snapshot,
    currentSnapshot,
    summary: {
      freshCitations,
      shiftedCitations,
      staleCitations,
      staleCommands,
      structuralChanges,
    },
    citations,
    commands: commandResults,
    structuralDrift,
    evidenceDiff,
    ...(markdownLinks !== undefined ? { markdownLinks, markdownHeaderStale } : {}),
    notices,
  });
}

function evaluateMarkdownLinkList(
  links: ReturnType<typeof parseMarkdownDocument>["links"],
  baseline: DiffBaseline,
): MarkdownLinkDrift[] {
  return links.map((link) => {
    if (!link.repoRelPath || link.errorReason) {
      return {
        section: link.section,
        label: link.label,
        rawTarget: link.rawTarget,
        path: link.repoRelPath,
        startLine: link.startLine,
        endLine: link.endLine,
        status: "stale",
        resolved: null,
        reason: link.errorReason ?? "Invalid link target",
      };
    }
    if (link.startLine < 1 || link.startLine > link.endLine) {
      return {
        section: link.section,
        label: link.label,
        rawTarget: link.rawTarget,
        path: link.repoRelPath,
        startLine: link.startLine,
        endLine: link.endLine,
        status: "stale",
        resolved: null,
        reason: "Invalid line range in Markdown link",
      };
    }
    const evaluated = evaluateCitationDrift(
      { path: link.repoRelPath, startLine: link.startLine, endLine: link.endLine },
      baseline,
    );
    return {
      section: link.section,
      label: link.label,
      rawTarget: link.rawTarget,
      path: link.repoRelPath,
      startLine: link.startLine,
      endLine: link.endLine,
      status: evaluated.status,
      resolved: evaluated.resolved,
      reason: evaluated.reason,
    };
  });
}

/** Audit a generated ONBOARDING.md standalone using its embedded snapshot header and source links. */
export function checkMarkdownFreshness(input: {
  directory: string;
  markdownPath: string;
}): FreshnessReport {
  const { root, gitRoot, snapshot: currentSnapshot, paths: currentPaths } = openRepository(input.directory);
  const mdText = readFileSync(input.markdownPath, "utf8");
  const parsed = parseMarkdownDocument(input.markdownPath, root, mdText, currentSnapshot.scope);
  const baseline = createDiffBaseline(root, gitRoot, parsed.baselineSnapshot.scope, parsed.baselineSnapshot);
  const markdownLinks = evaluateMarkdownLinkList(parsed.links, baseline);

  const notices: string[] = [];
  const markdownHeaderStale = parsed.headerMissing ||
    parsed.baselineSnapshot.commit !== currentSnapshot.commit ||
    parsed.baselineSnapshot.dirty !== currentSnapshot.dirty ||
    parsed.baselineSnapshot.scope !== currentSnapshot.scope;

  if (parsed.headerMissing) {
    notices.push("Snapshot header is missing or malformed; could not identify baseline commit.");
  } else if (parsed.baselineSnapshot.dirty) {
    notices.push("Embedded report baseline was collected from a dirty working tree; modified files are treated as stale.");
  }
  if (!parsed.headerMissing && parsed.baselineSnapshot.scope !== currentSnapshot.scope) {
    notices.push(`Scope mismatch: report specifies "${parsed.baselineSnapshot.scope}", current directory is "${currentSnapshot.scope}".`);
  }
  if (!parsed.headerMissing && markdownHeaderStale) {
    notices.push(`Report snapshot header points to HEAD ${parsed.baselineSnapshot.commit ?? "unborn"} (dirty=${parsed.baselineSnapshot.dirty}); current HEAD is ${currentSnapshot.commit ?? "unborn"} (dirty=${currentSnapshot.dirty}).`);
  }

  const modifiedPaths = new Set<string>();
  const addedFiles: string[] = [];
  const removedFiles: string[] = [];
  const renamedFiles: StructuralDrift["renamedFiles"] = [];
  const currentSet = new Set(currentPaths);

  if (baseline.commitAvailable) {
    for (const record of baseline.byOldPath.values()) {
      const from = fromGitPath(baseline.scope, record.oldPath);
      const to = fromGitPath(baseline.scope, record.newPath);
      if (record.deleted && from) removedFiles.push(from);
      else if (record.renamed && from && to) renamedFiles.push({ from, to });
      else if (from && currentSet.has(from)) modifiedPaths.add(from);
    }
    for (const record of baseline.byNewPath.values()) {
      const to = fromGitPath(baseline.scope, record.newPath);
      if (record.added && to) addedFiles.push(to);
    }
  }
  const modifiedFiles = [...modifiedPaths].sort();
  const structuralDrift: StructuralDrift = {
    addedFiles: addedFiles.sort(),
    removedFiles: removedFiles.sort(),
    modifiedFiles,
    renamedFiles: renamedFiles.sort((a, b) => a.from.localeCompare(b.from)),
    newTestFiles: addedFiles.filter((p) => classifyRepoFile(p, true) === "test").sort(),
    changedManifests: [...addedFiles, ...removedFiles, ...modifiedFiles]
      .filter((p) => classifyRepoFile(p, true) === "manifest").sort(),
    changedConfigs: [...addedFiles, ...removedFiles, ...modifiedFiles]
      .filter((p) => classifyRepoFile(p, true) === "config").sort(),
  };

  const freshCitations = markdownLinks.filter((item) => item.status === "fresh").length;
  const shiftedCitations = markdownLinks.filter((item) => item.status === "shifted").length;
  const staleCitations = markdownLinks.filter((item) => item.status === "stale").length;
  const overallStatus: CitationDriftStatus = parsed.headerMissing || staleCitations > 0
    ? "stale"
    : shiftedCitations > 0
      ? "shifted"
      : "fresh";

  return freshnessReportSchema.parse({
    mode: "markdown",
    overallStatus,
    baselineSnapshot: parsed.baselineSnapshot,
    currentSnapshot,
    summary: {
      freshCitations,
      shiftedCitations,
      staleCitations,
      staleCommands: 0,
      structuralChanges: summarizeStructuralCount(structuralDrift),
    },
    citations: [],
    commands: [],
    structuralDrift,
    markdownLinks,
    markdownHeaderStale,
    notices,
  });
}

export function formatFreshnessSummary(report: FreshnessReport): string {
  const lines = [
    `Freshness (${report.mode}): ${report.overallStatus.toUpperCase()}`,
    `Baseline HEAD: ${report.baselineSnapshot.commit ?? "unborn"} (dirty=${report.baselineSnapshot.dirty}) -> Current HEAD: ${report.currentSnapshot.commit ?? "unborn"} (dirty=${report.currentSnapshot.dirty})`,
    `Citations: ${report.summary.freshCitations} fresh, ${report.summary.shiftedCitations} shifted, ${report.summary.staleCitations} stale | Stale commands: ${report.summary.staleCommands} | Structural changes: ${report.summary.structuralChanges}`,
  ];

  const shifted = report.citations.filter((c) => c.status === "shifted");
  if (shifted.length) {
    lines.push("", "Shifted citations (auto-updatable):");
    for (const item of shifted) {
      lines.push(`  - ${item.claimPath}: ${item.original.path}${formatRange(item.original)} -> ${item.resolved!.path}${formatRange(item.resolved!)} (${item.reason})`);
    }
  }

  const stale = report.citations.filter((c) => c.status === "stale");
  if (stale.length) {
    lines.push("", "Stale citations:");
    for (const item of stale) {
      lines.push(`  - ${item.claimPath}: ${item.original.path}${formatRange(item.original)} (${item.reason})`);
    }
  }

  const staleMd = report.markdownLinks?.filter((l) => l.status !== "fresh") ?? [];
  if (staleMd.length) {
    lines.push("", `Markdown links needing attention (${staleMd.length}):`);
    for (const link of staleMd) {
      const next = link.resolved ? ` -> ${link.resolved.path}${formatRange(link.resolved)}` : "";
      lines.push(`  - [${link.status}] ${link.section}: ${link.rawTarget}${next} (${link.reason})`);
    }
  }

  const badCmds = report.commands.filter((c) => c.status === "stale");
  if (badCmds.length) {
    lines.push("", "Stale commands:");
    for (const cmd of badCmds) {
      lines.push(`  - ${cmd.claimPath} (${cmd.command}): ${cmd.reasons.join("; ")}`);
    }
  }

  if (report.evidenceDiff) {
    const d = report.evidenceDiff;
    const summaryParts: string[] = [];
    if (d.addedRoutes.length || d.removedRoutes.length) {
      summaryParts.push(`routes +${d.addedRoutes.length}/-${d.removedRoutes.length}`);
    }
    if (d.addedProxies.length || d.removedProxies.length) {
      summaryParts.push(`proxies +${d.addedProxies.length}/-${d.removedProxies.length}`);
    }
    if (d.addedPrefixes.length || d.removedPrefixes.length) {
      summaryParts.push(`prefixes +${d.addedPrefixes.length}/-${d.removedPrefixes.length}`);
    }
    if (d.addedDeclarations.length || d.removedDeclarations.length) {
      summaryParts.push(`declarations +${d.addedDeclarations.length}/-${d.removedDeclarations.length}`);
    }
    if (summaryParts.length) {
      lines.push("", `Structural evidence delta: ${summaryParts.join(", ")}`);
    }
  }

  if (report.notices.length) {
    lines.push("", "Notices:");
    for (const note of report.notices) lines.push(`  - ${note}`);
  }
  return lines.join("\n");
}

function parseFreshnessCli(args: string[]) {
  const json = args.includes("--json");
  const failOnStale = args.includes("--fail-on-stale");
  const markdownMode = args.includes("--markdown");
  const noJs = args.includes("--no-js");
  const noPy = args.includes("--no-py");
  const noGo = args.includes("--no-go");
  const positional = args.filter(
    (arg) => !["--json", "--fail-on-stale", "--markdown", "--no-js", "--no-py", "--no-go"].includes(arg),
  );
  if (positional.some((arg) => arg.startsWith("--"))) {
    throw new Error("Usage: npm run freshness -- <repo> <evidence.json> <brief.json> [<output.md>] [--json] [--fail-on-stale] [--no-js] [--no-py] [--no-go] | --markdown <repo> <ONBOARDING.md>");
  }
  return {
    json,
    failOnStale,
    markdownMode,
    includeJs: !noJs,
    includePy: !noPy,
    includeGo: !noGo,
    positional,
  };
}

if (isMainModule(import.meta.url)) {
  entryPoint(() => {
    const parsed = parseFreshnessCli(process.argv.slice(2));
    let report: FreshnessReport;
    if (parsed.markdownMode) {
      const [directory, markdownPath, extra] = parsed.positional;
      if (!directory || !markdownPath || extra) {
        throw new Error("Usage: npm run freshness -- --markdown <repo-directory> <ONBOARDING.md> [--json] [--fail-on-stale]");
      }
      report = checkMarkdownFreshness({ directory, markdownPath });
    } else {
      const [directory, evidencePath, briefPath, markdownPath, extra] = parsed.positional;
      if (!directory || !evidencePath || !briefPath || extra) {
        throw new Error("Usage: npm run freshness -- <repo-directory> <evidence.json> <brief.json> [<output.md>] [--json] [--fail-on-stale]");
      }
      const evidence = evidenceSchema.parse(JSON.parse(readFileSync(evidencePath, "utf8")));
      const brief = briefSchema.parse(JSON.parse(readFileSync(briefPath, "utf8")));
      report = checkFreshness({
        directory,
        evidence,
        brief,
        markdownPath,
        includeJs: parsed.includeJs,
        includePy: parsed.includePy,
        includeGo: parsed.includeGo,
      });
    }

    console.log(parsed.json ? JSON.stringify(report, null, 2) : formatFreshnessSummary(report));
    if (parsed.failOnStale && report.overallStatus !== "fresh") {
      process.exitCode = 1;
    }
  });
}
