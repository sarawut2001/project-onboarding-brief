import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { entryPoint, openRepository, readEvidenceFile } from "./repository.js";
import { briefSchema, evidenceSchema, type Brief, type Citation, type Evidence } from "./schema.js";

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_\[\]<>|]/g, "\\$&");
}

function diagramLabel(text: string): string {
  return text.replace(/["#&<>;`]/g, " ");
}

export function renderReport(
  directory: string, inventory: Evidence, brief: Brief, output: string,
): string {
  const { root, snapshot } = openRepository(directory);
  if (Object.entries(snapshot).some(([key, value]) =>
    inventory.snapshot[key as keyof Evidence["snapshot"]] !== value)) {
    throw new Error("Repository snapshot differs from the inventory. Recollect evidence before rendering.");
  }

  const files = new Map(inventory.files.map((file) => [file.path, file]));
  const checked = new Set<string>();

  function cite(ref: Citation): string {
    const file = files.get(ref.path);
    if (!file || ref.endLine > file.lineCount) {
      throw new Error(`Citation outside the inventory: ${ref.path}:${ref.startLine}-${ref.endLine}`);
    }
    const sourcePath = resolve(directory, ref.path);
    if (!checked.has(ref.path)) {
      if (readEvidenceFile(root, ref.path).sha256 !== file.sha256) {
        throw new Error(`Evidence changed: ${ref.path}. Recollect evidence and recheck citations.`);
      }
      checked.add(ref.path);
    }

    const target = relative(resolve(dirname(output)), sourcePath).split(sep)
      .map((part) => encodeURIComponent(part).replace(/[()]/g, (c) => c === "(" ? "%28" : "%29"))
      .join("/");
    const range = ref.startLine === ref.endLine ? "" : `-L${ref.endLine}`;
    return `[${escapeMarkdown(ref.path)}:${ref.startLine}](${target}#L${ref.startLine}${range})`;
  }

  function claim(item: Brief["overview"]): string {
    const status = item.status === "inferred" ? "**Inferred.** " : "";
    return `${status}${escapeMarkdown(item.text)} (${item.evidence.map(cite).join(", ")})`;
  }

  const names = new Map(brief.components.map(({ id, name }) => [id, name]));
  const bullets = (claims: Brief["stack"]) => claims.map((item) => `- ${claim(item)}`);
  const featureRows = brief.features.map(({ name, code, tests }) =>
    `| ${escapeMarkdown(name)} | ${claim(code)} | ${tests ? claim(tests) : "Unknown"} | Unknown | Unknown |`);

  return [
    `# ${escapeMarkdown(brief.title)}`,
    "",
    `Scope **${escapeMarkdown(snapshot.scope)}** · Branch **${escapeMarkdown(snapshot.branch ?? "detached")}** · HEAD \`${snapshot.commit ?? "unborn"}\``,
    "",
    snapshot.dirty
      ? "The analysis covers the working tree, including changes outside HEAD within this scope."
      : "The scoped working tree was clean when evidence was collected.",
    "",
    "## Project in a minute",
    "",
    claim(brief.overview),
    "",
    "## Technology and components",
    "",
    ...bullets(brief.stack),
    "",
    '```mermaid',
    "flowchart LR",
    ...brief.components.map(({ id, name }) => `    n_${id}["${diagramLabel(name)}"]`),
    ...brief.connections.map(({ from, to, status }) =>
      `    n_${from} ${status === "inferred" ? "-.->" : "-->"} n_${to}`),
    '```',
    "",
    ...brief.components.map((item) => `- **${escapeMarkdown(item.name)}** · ${claim(item)}`),
    ...brief.connections.map((item) =>
      `- ${escapeMarkdown(names.get(item.from)!)} → ${escapeMarkdown(names.get(item.to)!)} · ${claim(item)}`),
    "",
    `## Follow ${escapeMarkdown(brief.flow.name)}`,
    "",
    "The diagram describes the path found in source. Any inferred step is marked below.",
    "",
    '```mermaid',
    "sequenceDiagram",
    ...brief.components
      .filter(({ id }) => brief.flow.steps.some(({ from, to }) => id === from || id === to))
      .map(({ id, name }) => `    participant n_${id} as ${diagramLabel(name)}`),
    ...brief.flow.steps.map(({ from, to, text, status }) =>
      `    n_${from}->>n_${to}: ${status === "inferred" ? "[Inferred] " : ""}${diagramLabel(text)}`),
    '```',
    "",
    ...brief.flow.steps.map((item, index) => `${index + 1}. ${claim(item)}`),
    ...(brief.flow.failure ? ["", `**Failure path.** ${claim(brief.flow.failure)}`] : []),
    "",
    "## Business rules",
    "",
    ...(brief.rules.length ? bullets(brief.rules) : ["No rule supported by the inspected evidence."]),
    "",
    "## Feature status",
    "",
    "Test evidence describes test source. This report has no recorded test runs, deployment records, or rollout records.",
    "",
    ...(featureRows.length
      ? ["| Feature | Code in scope | Test source | Deployment | User availability |",
        "| --- | --- | --- | --- | --- |",
        ...featureRows]
      : ["No features assessed in this brief."]),
    "",
    "## Where to start",
    "",
    ...brief.firstReads.map((item, index) => `${index + 1}. ${claim(item)}`),
    "",
    "## Questions for the team",
    "",
    ...(brief.openQuestions.length ? brief.openQuestions.map((item) => `- ${escapeMarkdown(item)}`)
      : ["No open questions recorded for this scope."]),
    "",
  ].join("\n");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  entryPoint(() => {
    const [directory, inventoryPath, briefPath, output, extra] = process.argv.slice(2);
    if (!directory || !inventoryPath || !briefPath || !output || extra) {
      throw new Error("Usage: npm run report -- <repo-directory> <evidence.json> <brief.json> <output.md>");
    }
    const inventory = evidenceSchema.parse(JSON.parse(readFileSync(inventoryPath, "utf8")));
    const brief = briefSchema.parse(JSON.parse(readFileSync(briefPath, "utf8")));
    const report = renderReport(directory, inventory, brief, output);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, report);
    console.log(`Wrote onboarding report to ${output}`);
  });
}
