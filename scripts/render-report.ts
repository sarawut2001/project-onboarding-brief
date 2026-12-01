import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { entryPoint, openRepository, readEvidenceFile, validateCommandDirectory } from "./repository.js";
import { briefSchema, evidenceSchema, type Brief, type Citation, type Evidence } from "./schema.js";

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_\[\]<>|]/g, "\\$&");
}

function diagramLabel(text: string): string {
  return text.replace(/["#&<>;`]/g, " ");
}

const labels = {
  en: {
    scope: "Scope", branch: "Branch", detached: "detached", unborn: "unborn",
    dirty: "The analysis covers the working tree, including changes outside HEAD within this scope.",
    clean: "The scoped working tree was clean when evidence was collected.",
    overview: "Project in a minute", local: "Run locally",
    prerequisites: "Before you start", verification: "Check that it is running",
    workingDirectory: "Run from", root: "analyzed directory", blockers: "What to confirm",
    setupUnknown: "No local startup command was verified from source.",
    firstTask: "Your first task", files: "Files to open", tests: "Tests to run",
    criteria: "How to know the first task is done", test: "Test", verificationGap: "Test gap",
    testNote: "These commands come from source. This brief records no test run.",
    testsUnknown: "No targeted test was verified from source.",
    inferred: "Inferred.", architecture: "Technology and components",
    follow: "Follow", sequenceNote: "The diagram describes the path found in source.",
    failure: "Failure path.", rules: "Business rules",
    noRules: "No rule supported by the inspected evidence.",
    featureStatus: "Feature status", unknown: "Unknown",
    statusNote: "Test evidence describes test source. This report has no recorded test runs, deployment records, or rollout records.",
    featureColumns: "| Feature | Code in scope | Test source | Deployment | User availability |",
    firstReads: "Where to start", questions: "Questions for the team",
    noQuestions: "No open questions recorded for this scope.",
  },
  th: {
    scope: "ขอบเขต", branch: "Branch", detached: "detached", unborn: "ยังไม่มี commit",
    dirty: "รายงานอ้างอิงไฟล์ในเครื่อง รวมการแก้ไขในขอบเขตนี้ที่ยังไม่ได้ commit",
    clean: "ไฟล์ในขอบเขตนี้ตรงกับ Git ตอนเก็บหลักฐาน",
    overview: "รู้จักโปรเจกต์ในหนึ่งนาที", local: "วิธีรันในเครื่อง",
    prerequisites: "สิ่งที่ต้องเตรียม", verification: "เช็กว่าระบบรันได้",
    workingDirectory: "รันจาก", root: "โฟลเดอร์ที่สำรวจ", blockers: "สิ่งที่ต้องยืนยัน",
    setupUnknown: "ยังหาคำสั่งเปิดระบบในเครื่องที่ยืนยันจากซอร์สไม่ได้",
    firstTask: "เริ่มงานแรก", files: "ไฟล์ที่ควรเปิด", tests: "เทสต์ที่ควรเลือก",
    criteria: "เกณฑ์ว่างานแรกสำเร็จ", test: "เทสต์", verificationGap: "ส่วนที่ยังไม่มีเทสต์ยืนยัน",
    testNote: "คำสั่งมาจากซอร์ส รายงานนี้ไม่มีผลรันเทสต์",
    testsUnknown: "ยังหาเทสต์เฉพาะงานที่ยืนยันจากซอร์สไม่ได้",
    inferred: "ข้อสันนิษฐาน", architecture: "เทคโนโลยีและส่วนประกอบ",
    follow: "ตามรอย", sequenceNote: "ภาพนี้แสดงเส้นทางที่พบในซอร์ส",
    failure: "กรณีที่ไม่สำเร็จ", rules: "กฎธุรกิจ",
    noRules: "ยังไม่พบหลักฐานที่รองรับกฎธุรกิจในขอบเขตนี้",
    featureStatus: "สถานะฟีเจอร์", unknown: "ยังไม่ทราบ",
    statusNote: "หลักฐานเทสต์มาจากซอร์ส รายงานนี้ไม่มีผลรันเทสต์หรือข้อมูลการ deploy และเปิดใช้งาน",
    featureColumns: "| ฟีเจอร์ | โค้ดในขอบเขต | ซอร์สเทสต์ | Deployment | การเปิดให้ใช้ |",
    firstReads: "อ่านเพิ่มเติมตรงไหน", questions: "คำถามที่ควรถามทีม",
    noQuestions: "ไม่มีคำถามค้างสำหรับขอบเขตนี้",
  },
} as const;

export function renderReport(
  directory: string, inventory: Evidence, brief: Brief, output: string,
): string {
  const copy = labels[brief.locale ?? "en"];
  const { root, gitRoot, snapshot } = openRepository(directory);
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
    const status = item.status === "inferred" ? `**${copy.inferred}** ` : "";
    return `${status}${escapeMarkdown(item.text)} (${item.evidence.map(cite).join(", ")})`;
  }

  function showCommand(item: NonNullable<Brief["localSetup"]>["steps"][number]): string[] {
    validateCommandDirectory(root, gitRoot, item.cwd);
    const fence = "~".repeat(Math.max(3, ...Array.from(item.command.matchAll(/~+/g), ([run]) => run.length + 1)));
    return [claim(item), "", `**${copy.workingDirectory}** ${escapeMarkdown(item.cwd === "." ? copy.root : item.cwd)}`,
      "", `${fence}sh`, item.command, fence, ""];
  }

  function showBlockers(blockers: string[]): string[] {
    return blockers.length
      ? [`### ${copy.blockers}`, "", ...blockers.map((item) => `- ${escapeMarkdown(item)}`), ""]
      : [];
  }

  const names = new Map(brief.components.map(({ id, name }) => [id, name]));
  const bullets = (claims: Brief["stack"]) => claims.map((item) => `- ${claim(item)}`);
  const featureRows = brief.features.map(({ name, code, tests }) =>
    `| ${escapeMarkdown(name)} | ${claim(code)} | ${tests ? claim(tests) : copy.unknown} | ${copy.unknown} | ${copy.unknown} |`);
  const { localSetup, firstTask } = brief;
  const testNumbers = new Map(firstTask?.tests.map(({ id }, index) => [id, index + 1]));

  function showCriterion(criterion: NonNullable<Brief["firstTask"]>["criteria"][number]): string {
    const verification = criterion.verification;
    const checks = verification.kind === "tests"
      ? verification.ids.map((id) => `[${copy.test} ${testNumbers.get(id)}](#first-task-test-${id})`).join(", ")
      : `**${copy.verificationGap}** ${escapeMarkdown(verification.reason)}`;
    return `- ${claim(criterion)} · ${checks}`;
  }

  return [
    `# ${escapeMarkdown(brief.title)}`,
    "",
    `${copy.scope} **${escapeMarkdown(snapshot.scope)}** · ${copy.branch} **${escapeMarkdown(snapshot.branch ?? copy.detached)}** · HEAD \`${snapshot.commit ?? copy.unborn}\``,
    "",
    snapshot.dirty ? copy.dirty : copy.clean,
    "",
    `## ${copy.overview}`,
    "",
    claim(brief.overview),
    "",
    ...(localSetup ? [
      `## ${copy.local}`, "",
      ...(localSetup.prerequisites.length ? [`### ${copy.prerequisites}`, "", ...bullets(localSetup.prerequisites), ""] : []),
      ...showBlockers(localSetup.blockers),
      ...(localSetup.steps.length ? localSetup.steps.flatMap(showCommand) : [copy.setupUnknown, ""]),
      ...(localSetup.verification ? [`### ${copy.verification}`, "", ...showCommand(localSetup.verification)] : []),
    ] : []),
    ...(firstTask ? [
      `## ${copy.firstTask}`, "",
      `**${escapeMarkdown(firstTask.title)}**`, "", escapeMarkdown(firstTask.goal), "",
      ...(firstTask.criteria.length ? [`### ${copy.criteria}`, "", ...firstTask.criteria.map(showCriterion), ""] : []),
      `### ${copy.files}`, "", ...firstTask.files.map((item, index) => `${index + 1}. ${claim(item)}`), "",
      `### ${copy.tests}`, "",
      ...(firstTask.tests.length ? [
        copy.testNote, "",
        ...firstTask.tests.flatMap((test, index) => [
          ...(test.id ? [`<a id="first-task-test-${test.id}"></a>`, "", `#### ${copy.test} ${index + 1}`, ""] : []),
          ...showCommand(test),
        ]),
      ] : [copy.testsUnknown, ""]),
      ...showBlockers(firstTask.blockers),
    ] : []),
    `## ${copy.architecture}`,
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
    `## ${copy.follow} ${escapeMarkdown(brief.flow.name)}`,
    "",
    copy.sequenceNote,
    "",
    '```mermaid',
    "sequenceDiagram",
    ...brief.components
      .filter(({ id }) => brief.flow.steps.some(({ from, to }) => id === from || id === to))
      .map(({ id, name }) => `    participant n_${id} as ${diagramLabel(name)}`),
    ...brief.flow.steps.map(({ from, to, text, status }) =>
      `    n_${from}->>n_${to}: ${status === "inferred" ? `[${copy.inferred}] ` : ""}${diagramLabel(text)}`),
    '```',
    "",
    ...brief.flow.steps.map((item, index) => `${index + 1}. ${claim(item)}`),
    ...(brief.flow.failure ? ["", `**${copy.failure}** ${claim(brief.flow.failure)}`] : []),
    "",
    `## ${copy.rules}`,
    "",
    ...(brief.rules.length ? bullets(brief.rules) : [copy.noRules]),
    "",
    ...(featureRows.length ? [
      `## ${copy.featureStatus}`, "", copy.statusNote, "",
      copy.featureColumns, "| --- | --- | --- | --- | --- |", ...featureRows, "",
    ] : []),
    ...(brief.firstReads.length ? [
      `## ${copy.firstReads}`, "",
      ...brief.firstReads.map((item, index) => `${index + 1}. ${claim(item)}`), "",
    ] : []),
    `## ${copy.questions}`,
    "",
    ...(brief.openQuestions.length ? brief.openQuestions.map((item) => `- ${escapeMarkdown(item)}`)
      : [copy.noQuestions]),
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
