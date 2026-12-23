export interface ParsedReportSection {
  heading: string;
  body: string;
  fullText: string;
}

export interface ParsedReportDocument {
  header: string;
  sections: ParsedReportSection[];
}

export interface SectionMergeResult {
  mergedMarkdown?: string;
  conflicts: string[];
  preservedSections: string[];
  patchedSections: string[];
  replacedSections: string[];
}

/** Split Markdown into top header + level-2 (`## `) sections while ignoring fences and HTML comments. */
export function splitReportDocument(markdown: string): ParsedReportDocument {
  const lines = markdown.split(/\r?\n/);
  const headerLines: string[] = [];
  const sections: ParsedReportSection[] = [];

  let currentHeading: string | null = null;
  let currentLines: string[] = [];
  let inComment = false;
  let fenceMarker: { char: string; len: number } | null = null;

  const flushSection = () => {
    if (currentHeading === null) return;
    while (currentLines.length > 0 && currentLines[currentLines.length - 1] === "") currentLines.pop();
    const body = currentLines.join("\n");
    const fullText = body ? `${currentHeading}\n\n${body}` : currentHeading;
    sections.push({ heading: currentHeading, body, fullText });
    currentLines = [];
  };

  for (const line of lines) {
    if (fenceMarker) {
      if (new RegExp(`^ {0,3}${fenceMarker.char}{${fenceMarker.len},}[ \t]*$`).test(line)) {
        fenceMarker = null;
      }
      if (currentHeading === null) headerLines.push(line);
      else currentLines.push(line);
      continue;
    }

    if (inComment) {
      if (line.includes("-->")) inComment = false;
      if (currentHeading === null) headerLines.push(line);
      else currentLines.push(line);
      continue;
    }

    if (/^ {0,3}<!--/.test(line) && !line.includes("-->")) {
      inComment = true;
      if (currentHeading === null) headerLines.push(line);
      else currentLines.push(line);
      continue;
    }

    const fence = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      fenceMarker = { char: fence[1][0], len: fence[1].length };
      if (currentHeading === null) headerLines.push(line);
      else currentLines.push(line);
      continue;
    }

    const headingMatch = line.match(/^##\s+(.+)$/);
    if (headingMatch) {
      flushSection();
      currentHeading = line.trimEnd();
      currentLines = [];
      continue;
    }

    if (currentHeading === null) {
      headerLines.push(line);
    } else {
      if (currentLines.length === 0 && line === "") continue;
      currentLines.push(line);
    }
  }

  flushSection();
  while (headerLines.length > 0 && headerLines[headerLines.length - 1] === "") headerLines.pop();

  return {
    header: headerLines.join("\n"),
    sections,
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractInlineCitationLinks(sectionText: string): Array<{ full: string; index: number }> {
  const results: Array<{ full: string; index: number }> = [];
  const lines = sectionText.split(/\r?\n/);
  let offset = 0;
  let fenceMarker: { char: string; len: number } | null = null;
  let inComment = false;

  for (const line of lines) {
    const lineLenWithNewline = line.length + 1;
    if (fenceMarker) {
      if (new RegExp(`^ {0,3}${fenceMarker.char}{${fenceMarker.len},}[ \t]*$`).test(line)) {
        fenceMarker = null;
      }
      offset += lineLenWithNewline;
      continue;
    }
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      offset += lineLenWithNewline;
      continue;
    }
    if (/^ {0,3}<!--/.test(line) && !line.includes("-->")) {
      inComment = true;
      offset += lineLenWithNewline;
      continue;
    }
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      fenceMarker = { char: fence[1][0], len: fence[1].length };
      offset += lineLenWithNewline;
      continue;
    }
    for (const match of line.matchAll(/\[[^\]]+\]\([^)\s]+#L\d+(?:-L\d+)?\)/g)) {
      results.push({ full: match[0], index: offset + (match.index ?? 0) });
    }
    offset += lineLenWithNewline;
  }

  return results;
}

function tryPatchOnlyCitationLinks(
  oldText: string,
  newText: string,
  existingText: string,
): { patchedText?: string; reason?: string } {
  const oldLinks = extractInlineCitationLinks(oldText);
  const newLinks = extractInlineCitationLinks(newText);
  if (oldLinks.length !== newLinks.length) {
    return { reason: "generated section structure changed beyond inline citation links" };
  }

  // Verify that oldText becomes byte-identical to newText once shifted links are substituted.
  let cursor = 0;
  let oldTemplate = "";
  let newTemplate = "";
  let newCursor = 0;

  const changedPairs: Array<{ from: string; to: string }> = [];
  for (let i = 0; i < oldLinks.length; i++) {
    const o = oldLinks[i];
    const n = newLinks[i];
    oldTemplate += oldText.slice(cursor, o.index) + `\0LINK${i}\0`;
    newTemplate += newText.slice(newCursor, n.index) + `\0LINK${i}\0`;
    cursor = o.index + o.full.length;
    newCursor = n.index + n.full.length;
    if (o.full !== n.full) changedPairs.push({ from: o.full, to: n.full });
  }
  oldTemplate += oldText.slice(cursor);
  newTemplate += newText.slice(newCursor);

  if (oldTemplate !== newTemplate) {
    return { reason: "command blocks, anchors, or structural content changed inside edited section" };
  }

  if (changedPairs.length === 0) {
    return { patchedText: existingText };
  }

  // Replace only uniquely identifiable old citation links inside user's edited prose.
  const pairMap = new Map<string, Set<string>>();
  for (const pair of changedPairs) {
    const targets = pairMap.get(pair.from) ?? new Set<string>();
    targets.add(pair.to);
    pairMap.set(pair.from, targets);
  }

  let out = existingText;
  for (const [fromLink, toSet] of pairMap) {
    if (toSet.size !== 1) {
      return { reason: `ambiguous shifted citation link target for ${fromLink}` };
    }
    const [toLink] = toSet;
    const occurrences = out.match(new RegExp(escapeRegExp(fromLink), "g"))?.length ?? 0;
    const expectedOccurrences = changedPairs.filter((p) => p.from === fromLink).length;
    if (occurrences < expectedOccurrences) {
      return { reason: `missing expected baseline link ${fromLink} inside manually edited section` };
    }
    out = out.replaceAll(fromLink, toLink);
  }
  return { patchedText: out };
}

function mergeHeaderBlock(
  oldHeader: string,
  newHeader: string,
  existingHeader: string,
): { header?: string; conflict?: string } {
  if (existingHeader === oldHeader) return { header: newHeader };

  const oldLines = oldHeader.split(/\r?\n/);
  const newLines = newHeader.split(/\r?\n/);
  const provenancePattern = /^(?:Scope|ขอบเขต) \*\*.+?\*\* · Branch \*\*.+?\*\* · HEAD `[^`]+`$/;
  const oldProv = oldLines.find((line) => provenancePattern.test(line));
  const newProv = newLines.find((line) => provenancePattern.test(line));

  if (!oldProv || !newProv || !existingHeader.includes(oldProv)) {
    return { conflict: "Snapshot header provenance line was manually modified or removed." };
  }

  let merged = existingHeader.replace(oldProv, newProv);
  const statusLineCandidates = [
    "The scoped working tree was clean when evidence was collected.",
    "The analysis covers the working tree, including changes outside HEAD within this scope.",
    "ไฟล์ในขอบเขตนี้ตรงกับ Git ตอนเก็บหลักฐาน",
    "รายงานอ้างอิงไฟล์ในเครื่อง รวมการแก้ไขในขอบเขตนี้ที่ยังไม่ได้ commit",
  ];
  const oldStatus = oldLines.find((line) => statusLineCandidates.includes(line));
  const newStatus = newLines.find((line) => statusLineCandidates.includes(line));
  if (oldStatus && newStatus && oldStatus !== newStatus && merged.includes(oldStatus)) {
    merged = merged.replace(oldStatus, newStatus);
  }

  return { header: merged };
}

/**
 * Perform section-level merge between baseline rendered Markdown, user-edited Markdown on disk,
 * and updated Markdown, preserving custom prose/sections when there are no structural conflicts.
 */
export function mergeReportSections(input: {
  oldMarkdown: string;
  newMarkdown: string;
  existingMarkdown: string;
}): SectionMergeResult {
  const oldDoc = splitReportDocument(input.oldMarkdown);
  const newDoc = splitReportDocument(input.newMarkdown);
  const existingDoc = splitReportDocument(input.existingMarkdown);

  const conflicts: string[] = [];
  const preservedSections: string[] = [];
  const patchedSections: string[] = [];
  const replacedSections: string[] = [];

  const headerMerge = mergeHeaderBlock(oldDoc.header, newDoc.header, existingDoc.header);
  if (headerMerge.conflict || headerMerge.header === undefined) {
    conflicts.push(headerMerge.conflict ?? "Could not merge document header.");
  }

  const oldByHeading = new Map(oldDoc.sections.map((s) => [s.heading, s]));
  const existingByHeading = new Map(existingDoc.sections.map((s) => [s.heading, s]));
  const knownHeadings = new Set([
    ...oldDoc.sections.map((s) => s.heading),
    ...newDoc.sections.map((s) => s.heading),
  ]);

  // Verify every canonical section in oldDoc/newDoc can still be located unambiguously when touched.
  for (const newSec of newDoc.sections) {
    const oldSec = oldByHeading.get(newSec.heading);
    const existingSec = existingByHeading.get(newSec.heading);
    if (!existingSec) {
      if (oldSec && existingDoc.sections.length > 0) {
        conflicts.push(`Generated section ${newSec.heading} was removed or renamed in ONBOARDING.md.`);
      }
      continue;
    }
    if (oldSec && existingSec.fullText !== oldSec.fullText && newSec.fullText !== oldSec.fullText) {
      const patched = tryPatchOnlyCitationLinks(oldSec.fullText, newSec.fullText, existingSec.fullText);
      if (!patched.patchedText) {
        conflicts.push(`Cannot auto-merge manually edited section ${newSec.heading}: ${patched.reason}.`);
      }
    }
  }

  if (conflicts.length > 0 || headerMerge.header === undefined) {
    return { conflicts, preservedSections, patchedSections, replacedSections };
  }

  // Reconstruct sections keeping custom user sections near their previous predecessor heading.
  const customBefore = new Map<string, ParsedReportSection[]>();
  let lastKnownHeading = "__HEADER__";
  for (const sec of existingDoc.sections) {
    if (knownHeadings.has(sec.heading)) {
      lastKnownHeading = sec.heading;
    } else {
      const list = customBefore.get(lastKnownHeading) ?? [];
      list.push(sec);
      customBefore.set(lastKnownHeading, list);
      preservedSections.push(sec.heading);
    }
  }

  const chunks: string[] = [headerMerge.header];
  for (const custom of customBefore.get("__HEADER__") ?? []) {
    chunks.push(custom.fullText);
  }

  for (const newSec of newDoc.sections) {
    const oldSec = oldByHeading.get(newSec.heading);
    const existingSec = existingByHeading.get(newSec.heading);
    if (!existingSec || !oldSec || existingSec.fullText === oldSec.fullText) {
      chunks.push(newSec.fullText);
      replacedSections.push(newSec.heading);
    } else if (newSec.fullText === oldSec.fullText) {
      chunks.push(existingSec.fullText);
      preservedSections.push(newSec.heading);
    } else {
      const patched = tryPatchOnlyCitationLinks(oldSec.fullText, newSec.fullText, existingSec.fullText);
      if (!patched.patchedText) {
        return {
          conflicts: [`Cannot auto-merge manually edited section ${newSec.heading}: ${patched.reason}.`],
          preservedSections,
          patchedSections,
          replacedSections,
        };
      }
      chunks.push(patched.patchedText);
      if (patched.patchedText === existingSec.fullText) preservedSections.push(newSec.heading);
      else patchedSections.push(newSec.heading);
    }

    for (const custom of customBefore.get(newSec.heading) ?? []) {
      chunks.push(custom.fullText);
    }
  }

  return {
    mergedMarkdown: chunks.join("\n\n") + "\n",
    conflicts: [],
    preservedSections,
    patchedSections,
    replacedSections,
  };
}
