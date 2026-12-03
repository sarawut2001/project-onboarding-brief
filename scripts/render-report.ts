import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { entryPoint, openRepository, readEvidenceFile, startupFileStatus, validateCommandDirectory } from "./repository.js";
import { briefSchema, evidenceSchema, type Brief, type Citation, type Evidence } from "./schema.js";

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_\[\]<>|]/g, "\\$&");
}

function inlineCode(text: string): string {
  const fence = "`".repeat(Math.max(1, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length + 1)));
  const padding = fence.length > 1 ? " " : "";
  return `${fence}${padding}${text}${padding}${fence}`;
}

function diagramLabel(text: string): string {
  return text.replace(/["#&<>;`]/g, " ");
}

type FirstTaskTest = NonNullable<Brief["firstTask"]>["tests"][number];
type NpmScript = Exclude<FirstTaskTest["command"], string>;
type JsonResultCheck = Exclude<NonNullable<FirstTaskTest["resultCheck"]>, { kind: "summary" }>;

function shellArgument(value: string): string {
  return /^[\w./:=@+-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

function npmScriptCommand(cwd: string, gitRoot: string, script: NpmScript, forwardOptions: boolean): string {
  const manifestPath = relative(gitRoot, resolve(cwd, "package.json")).split(sep).join("/");
  let manifest: { scripts?: Record<string, unknown> } | null;
  try {
    manifest = JSON.parse(readEvidenceFile(gitRoot, manifestPath).text);
  } catch (error) {
    throw new Error(`Could not read the npm script manifest: ${manifestPath}`, { cause: error });
  }
  const scripts = manifest?.scripts;
  const scriptBody = scripts && typeof scripts === "object" && !Array.isArray(scripts) && Object.hasOwn(scripts, script.name)
    ? scripts[script.name] : undefined;
  if (typeof scriptBody !== "string" || !scriptBody.trim()) {
    throw new Error(`npm script "${script.name}" is not declared in ${manifestPath}`);
  }
  const args = script.args.length || forwardOptions ? ["--", ...script.args.map(shellArgument)] : [];
  return ["npm", "run", script.name, ...args].join(" ");
}

function checkJsonTestResults(command: string, check: JsonResultCheck): string {
  const jest = check.kind === "jest-json";
  const runner = jest ? "Jest" : "Vitest";
  const reporterFlag = jest ? "--json" : "--reporter=json";
  return [
    "(",
    "  test_report=$(mktemp) || exit 1",
    "  trap 'rm -f \"$test_report\"' 0",
    `  ${command} ${reporterFlag} --outputFile="$test_report" &&`,
    `  node --input-type=commonjs - "$test_report" ${check.minimumPassed} ${runner} <<'CHECK_TEST_RESULTS'`,
    'const [file, minimum, runner] = process.argv.slice(2);',
    'let result;',
    'try {',
    '  result = JSON.parse(require("node:fs").readFileSync(file, "utf8"));',
    '} catch {',
    '  console.error(`Could not read ${runner} JSON results.`);',
    '  process.exit(1);',
    '}',
    'const passed = result?.numPassedTests;',
    'if (result?.success !== true || !Number.isSafeInteger(passed) || passed < Number(minimum)) {',
    '  console.error(`${runner} reported ${passed ?? "unknown"} passing tests. Expected at least ${minimum} and a successful run.`);',
    '  process.exit(1);',
    '}',
    'console.log(`Verified ${passed} passing tests.`);',
    "CHECK_TEST_RESULTS",
    ")",
  ].join("\n");
}

const labels = {
  en: {
    scope: "Scope", branch: "Branch", detached: "detached", unborn: "unborn",
    dirty: "The analysis covers the working tree, including changes outside HEAD within this scope.",
    clean: "The scoped working tree was clean when evidence was collected.",
    overview: "Project in a minute", local: "Run locally",
    prerequisites: "Before you start", verification: "Check that it is running",
    workingDirectory: "Run from", root: "analyzed directory", blockers: "What to confirm",
    beforeCommand: "Before running this command", commandBlocked: "Command blocked by a required file",
    setupStep: "Setup step", prepareFile: "prepare first",
    completeStep: (step: number) => `Complete setup step ${step} first`,
    requirementTypes: { file: "File", service: "Service or resource", configuration: "Configuration" },
    fileStatus: { present: "found", missing: "missing", unavailable: "could not verify" },
    confirmLocally: "confirm locally", askTeam: "Ask the team for",
    setupUnknown: "No local startup command was verified from source.",
    firstTask: "Your first task", files: "Files to open", tests: "Tests to run",
    existingTests: "Existing tests you can run now", testsToAdd: "Tests to add", testToAdd: "Test to add",
    testResult: "What to look for in the test result",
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
    beforeCommand: "สิ่งที่ต้องมีก่อนรันคำสั่งนี้", commandBlocked: "คำสั่งนี้ยังรันไม่ได้จนกว่าจะมีไฟล์ที่ต้องใช้",
    setupStep: "ขั้นเตรียมระบบที่", prepareFile: "เตรียมก่อน",
    completeStep: (step: number) => `ทำขั้นเตรียมระบบที่ ${step} ก่อน`,
    requirementTypes: { file: "ไฟล์", service: "บริการหรือทรัพยากร", configuration: "ค่าตั้งค่า" },
    fileStatus: { present: "พบแล้ว", missing: "ไม่พบ", unavailable: "ยืนยันไฟล์ไม่ได้" },
    confirmLocally: "ให้ยืนยันในเครื่อง", askTeam: "ขอจากทีม",
    setupUnknown: "ยังหาคำสั่งเปิดระบบในเครื่องที่ยืนยันจากซอร์สไม่ได้",
    firstTask: "เริ่มงานแรก", files: "ไฟล์ที่ควรเปิด", tests: "เทสต์ที่ควรเลือก",
    existingTests: "เทสต์เดิมที่รันได้เลย", testsToAdd: "เทสต์ที่ต้องเขียนเพิ่ม", testToAdd: "เทสต์ที่ต้องเขียนเพิ่ม",
    testResult: "สิ่งที่ต้องดูจากผลรันเทสต์",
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

function buildReport(
  directory: string, inventory: Evidence, brief: Brief, output: string,
) {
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

  type StartupCommand = NonNullable<Brief["localSetup"]>["steps"][number];

  function showCommand(item: StartupCommand | FirstTaskTest,
    options?: { startup?: { rows: string[]; blocked: boolean }; resultCheck?: JsonResultCheck }): string[] {
    const cwd = validateCommandDirectory(root, gitRoot, item.cwd);
    const { startup, resultCheck } = options ?? {};
    const command = typeof item.command === "string" ? item.command
      : npmScriptCommand(cwd, gitRoot, item.command, resultCheck !== undefined);
    const details = [
      claim(item), "", `**${copy.workingDirectory}** ${escapeMarkdown(item.cwd === "." ? copy.root : item.cwd)}`, "",
      ...(startup?.rows.length ? [`**${copy.beforeCommand}**`, "", ...startup.rows, ""] : []),
    ];
    if (startup?.blocked) return [...details, `**${copy.commandBlocked}** ${inlineCode(command)}`, ""];

    const script = resultCheck ? checkJsonTestResults(command, resultCheck) : command;
    const fence = "~".repeat(Math.max(3, ...Array.from(script.matchAll(/~+/g), ([run]) => run.length + 1)));
    return [...details, `${fence}sh`, script, fence, ""];
  }

  const fileProducers = new Map<string, number>();
  const preparationLinks = new Map<string, { anchor: string; count: number }>();

  function showStartupCommand(item: StartupCommand, stepNumber?: number): string[] {
    const checks = (item.requirements ?? []).map((requirement) => {
      const path = requirement.kind === "file" ? requirement.path : undefined;
      const status = path === undefined ? undefined : startupFileStatus(gitRoot, path);
      const producer = path !== undefined && status === "missing" ? fileProducers.get(path) : undefined;
      const kind = copy.requirementTypes[requirement.kind];
      const fileState = status && copy.fileStatus[status];
      const state = producer === undefined ? (fileState ?? copy.confirmLocally) : copy.prepareFile;
      const file = path === undefined ? "" : ` ${inlineCode(path)}`;
      const preparation = producer === undefined ? "" : ` · [${copy.completeStep(producer)}](#startup-step-${producer})`;
      if (producer !== undefined) {
        const reference = `${file.trimStart()}${preparation}`;
        preparationLinks.set(reference, {
          anchor: `<a id="startup-step-${producer}"></a>`,
          count: (preparationLinks.get(reference)?.count ?? 0) + 1,
        });
      }
      const request = requirement.askTeam && status !== "present" && producer === undefined
        ? ` · **${copy.askTeam}** ${escapeMarkdown(requirement.askTeam)}` : "";
      return {
        row: `- **${kind} · ${state}**${file}${preparation} · ${claim(requirement)}${request}`,
        blocked: (status === "missing" && producer === undefined) || status === "unavailable",
      };
    });
    const blocked = checks.some((check) => check.blocked);
    const command = showCommand(item, { startup: { rows: checks.map(({ row }) => row), blocked } });
    if (stepNumber === undefined || !item.creates?.length) return command;

    if (!blocked) {
      for (const path of item.creates) {
        if (!fileProducers.has(path)) fileProducers.set(path, stepNumber);
      }
    }
    return [`<a id="startup-step-${stepNumber}"></a>`, "", `### ${copy.setupStep} ${stepNumber}`, "", ...command];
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
  const separateTests = brief.formatVersion === 3;
  const testNumbers = new Map(firstTask?.tests.map(({ id }, index) => [id, index + 1]));
  const testGaps = separateTests ? firstTask?.criteria.flatMap(({ verification }, index) =>
    verification.kind === "missing"
      ? [`<a id="first-task-gap-${index + 1}"></a>`, "", escapeMarkdown(verification.reason), ""]
      : []) ?? [] : [];

  function showCriterion(criterion: NonNullable<Brief["firstTask"]>["criteria"][number], index: number): string {
    const verification = criterion.verification;
    if (verification.kind === "tests") {
      const checks = verification.ids.map((id) =>
        `[${copy.test} ${testNumbers.get(id)}](#first-task-test-${id})`).join(", ");
      return `- ${claim(criterion)} · ${checks}`;
    }
    const gap = separateTests ? `[${copy.testToAdd}](#first-task-gap-${index + 1})`
      : `**${copy.verificationGap}** ${escapeMarkdown(verification.reason)}`;
    return `- ${claim(criterion)} · ${gap}`;
  }

  function showTest(test: FirstTaskTest, index: number): string[] {
    const check = separateTests ? test.resultCheck : undefined;
    return [
      ...(test.id ? [`<a id="first-task-test-${test.id}"></a>`, "", `#### ${copy.test} ${index + 1}`, ""] : []),
      ...showCommand(test, { resultCheck: check?.kind === "summary" ? undefined : check }),
      ...(check?.kind === "summary" ? [`**${copy.testResult}** ${escapeMarkdown(check.expected)}`, ""] : []),
    ];
  }

  const provenance = `${copy.scope} **${escapeMarkdown(snapshot.scope)}** · ${copy.branch} **${escapeMarkdown(snapshot.branch ?? copy.detached)}** · HEAD \`${snapshot.commit ?? copy.unborn}\``;
  const markdown = [
    `# ${escapeMarkdown(brief.title)}`,
    "",
    provenance,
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
      ...(localSetup.steps.length ? localSetup.steps.flatMap((step, index) => showStartupCommand(step, index + 1)) : [copy.setupUnknown, ""]),
      ...(localSetup.verification ? [`### ${copy.verification}`, "", ...showStartupCommand(localSetup.verification)] : []),
    ] : []),
    ...(firstTask ? [
      `## ${copy.firstTask}`, "",
      `**${escapeMarkdown(firstTask.title)}**`, "", escapeMarkdown(firstTask.goal), "",
      ...(firstTask.criteria.length ? [`### ${copy.criteria}`, "", ...firstTask.criteria.map(showCriterion), ""] : []),
      `### ${copy.files}`, "", ...firstTask.files.map((item, index) => `${index + 1}. ${claim(item)}`), "",
      `### ${separateTests ? copy.existingTests : copy.tests}`, "",
      ...(firstTask.tests.length ? [
        copy.testNote, "",
        ...firstTask.tests.flatMap(showTest),
      ] : [copy.testsUnknown, ""]),
      ...(testGaps.length ? [`### ${copy.testsToAdd}`, "", ...testGaps] : []),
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
  return { markdown, provenance, preparationLinks };
}

export function renderReport(directory: string, inventory: Evidence, brief: Brief, output: string): string {
  return buildReport(directory, inventory, brief, output).markdown;
}

export function verifyFinalReport(
  directory: string, inventory: Evidence, brief: Brief, output: string, finalMarkdown: string,
): void {
  const { provenance, preparationLinks } = buildReport(directory, inventory, brief, output);
  const lines = finalMarkdown.split(/\r?\n/);
  const headerEnd = lines.findIndex((line) => line.startsWith("## "));
  const header = headerEnd < 0 ? lines : lines.slice(0, headerEnd);
  const problems: string[] = [];
  if (!header.includes(provenance)) {
    problems.push(`Restore the generated snapshot header: ${provenance}`);
  }
  const missingAnchors = new Set<string>();
  for (const [reference, { anchor, count }] of preparationLinks) {
    if (lines.filter((line) => line === anchor).length !== 1) missingAnchors.add(anchor);
    if (lines.filter((line) => line.includes(reference)).length < count) {
      problems.push(`Keep ${count} occurrence(s) of this file preparation link: ${reference}`);
    }
  }
  for (const anchor of missingAnchors) {
    problems.push(`Keep this setup anchor once, above the step that creates the file: ${anchor}`);
  }
  if (problems.length) throw new Error(`Final report check failed:\n${problems.join("\n")}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  entryPoint(() => {
    const [directory, inventoryPath, briefPath, output, mode, ...extra] = process.argv.slice(2);
    if (!directory || !inventoryPath || !briefPath || !output || (mode && mode !== "--check") || extra.length) {
      throw new Error("Usage: npm run report -- <repo-directory> <evidence.json> <brief.json> <output.md> [--check]");
    }
    const inventory = evidenceSchema.parse(JSON.parse(readFileSync(inventoryPath, "utf8")));
    const brief = briefSchema.parse(JSON.parse(readFileSync(briefPath, "utf8")));
    if (mode === "--check") {
      verifyFinalReport(directory, inventory, brief, output, readFileSync(output, "utf8"));
      console.log(`Verified snapshot header and setup links in ${output}`);
      return;
    }
    const report = renderReport(directory, inventory, brief, output);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, report);
    console.log(`Wrote onboarding report to ${output}`);
  });
}
