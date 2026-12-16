import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import {
  formatCommandSafetyLine,
  inspectCommandSafety,
  validateCommandSafetyDeclaration,
} from "./command-safety.js";
import { entryPoint, isMainModule, openRepository, readEvidenceFile, startupFileStatus, validateCommandDirectory } from "./repository.js";
import { briefSchema, evidenceSchema, type Brief, type Citation, type Evidence } from "./schema.js";

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_\[\]<>|]/g, "\\$&");
}

function inlineCode(text: string): string {
  const fence = "`".repeat(Math.max(1, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length + 1)));
  const padding = fence.length > 1 ? " " : "";
  return `${fence}${padding}${text}${padding}${fence}`;
}

function startupAnchor(step: number): string {
  return `<a id="startup-step-${step}"></a>`;
}

function* markdownBlocks(lines: string[]): Generator<
  { kind: "line"; text: string } | { kind: "fence"; info: string; content: string[] }
> {
  for (let index = 0; index < lines.length; index++) {
    if (/^ {0,3}<!--/.test(lines[index])) {
      while (index < lines.length && !lines[index].includes("-->")) index++;
      continue;
    }
    const fence = lines[index].match(/^( {0,3})(`{3,}|~{3,})(.*)$/);
    if (!fence) {
      yield { kind: "line", text: lines[index] };
      continue;
    }
    const [, indent, marker, info] = fence;
    const closing = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \t]*$`);
    const start = index + 1;
    while (++index < lines.length && !closing.test(lines[index])) { /* Skip fenced content. */ }
    if (index < lines.length) {
      const unindent = new RegExp(`^ {0,${indent.length}}`);
      const content = lines.slice(start, index).map((line) => line.replace(unindent, ""));
      yield { kind: "fence", info: info.trim(), content };
    }
  }
}

const shellFence = /^(?:sh|bash|shell|zsh)?$/;

function startupCommandBlocks(lines: string[], heading: string, blockedLabel: string) {
  const blocks: Array<{ commands: string[]; before: string[] }> = [];
  let inSetup = false;
  let before: string[] = [];
  for (const block of markdownBlocks(lines)) {
    if (block.kind === "fence") {
      if (inSetup && shellFence.test(block.info)) {
        blocks.push({ commands: block.content.map((command) => command.trim()), before });
        before = [];
      }
      continue;
    }
    const line = block.text.trim();
    if (/^#{1,2}\s/.test(line)) {
      if (inSetup) break;
      inSetup = line === heading;
    } else if (inSetup && /^#{3,6}\s/.test(line)) {
      // The renderer places an anchor immediately before the heading it labels.
      const adjacentAnchor = before.at(-1);
      before = adjacentAnchor?.startsWith('<a id="startup-step-') ? [adjacentAnchor] : [];
    } else if (inSetup && line.startsWith(`**${blockedLabel}** `)) {
      blocks.push({ commands: [line], before });
      before = [];
    } else if (inSetup && line) {
      before.push(line);
    }
  }
  return blocks;
}

function testCommandBlocks(lines: string[]) {
  type TestEntry = { anchors: number; scripts: string[]; before: string[] };
  const tests = new Map<string, TestEntry>();
  let entry: TestEntry | undefined;
  for (const block of markdownBlocks(lines)) {
    if (block.kind === "fence") {
      if (entry && shellFence.test(block.info)) entry.scripts.push(block.content.join("\n"));
      continue;
    }
    const marker = block.text.match(/^ {0,3}<a id="first-task-test-([a-z][\da-z_]*)"><\/a>[ \t]*$/);
    if (marker) {
      const [, id] = marker;
      entry = tests.get(id) ?? { anchors: 0, scripts: [], before: [] };
      entry.anchors++;
      tests.set(id, entry);
    } else if (/^ {0,3}(?:#{1,3}\s|<a id="first-task-gap-)/.test(block.text)) {
      entry = undefined;
    } else if (entry && entry.scripts.length === 0 && block.text.trim()) {
      entry.before.push(block.text.trim());
    }
  }
  return tests;
}

function diagramLabel(text: string): string {
  return text.replace(/["#&<>;`]/g, " ");
}

type FirstTaskTest = NonNullable<Brief["firstTask"]>["tests"][number];
type JsonResultCheck = Exclude<NonNullable<FirstTaskTest["resultCheck"]>, { kind: "summary" }>;

export interface RenderOptions {
  strict?: boolean;
}

const packageRunners = new Set(["npm", "bun", "pnpm"]);
const envAssignment = /^[A-Za-z_][A-Za-z0-9_]*=/;

function declaredScriptCalls(command: string): Array<{ runner: string; name: string }> {
  const calls: Array<{ runner: string; name: string }> = [];
  let token = "";
  let segment: string[] = [];
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const pushToken = () => {
    if (token) {
      segment.push(token);
      token = "";
    }
  };
  const flushSegment = () => {
    pushToken();
    let index = 0;
    while (index < segment.length && envAssignment.test(segment[index])) index++;
    const [runner, subcommand, scriptName] = segment.slice(index);
    if (runner && packageRunners.has(runner) && (subcommand === "run" || subcommand === "run-script") &&
        scriptName && /^[a-z\d][\w.:-]*$/i.test(scriptName)) {
      calls.push({ runner, name: scriptName });
    }
    segment = [];
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      token += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else token += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "(" || ch === ")") {
      flushSegment();
      if (ch === "|" && command[i + 1] === "|") i++;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      flushSegment();
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    token += ch;
  }
  flushSegment();
  return calls;
}

function shellArgument(value: string): string {
  return /^[\w./:=@+-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

function readPackageScripts(
  cwd: string,
  gitRoot: string,
  optional = false,
): { manifestPath: string; scripts: Record<string, unknown> | undefined } | undefined {
  const manifestPath = relative(gitRoot, resolve(cwd, "package.json")).split(sep).join("/");
  let manifestText: string;
  try {
    manifestText = readEvidenceFile(gitRoot, manifestPath).text;
  } catch (error) {
    if (optional && error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw new Error(`Could not read the npm script manifest: ${manifestPath}`, { cause: error });
  }
  let manifest: { scripts?: Record<string, unknown> } | null;
  try {
    manifest = JSON.parse(manifestText);
  } catch (error) {
    throw new Error(`Could not read the npm script manifest: ${manifestPath}`, { cause: error });
  }
  const scripts = manifest?.scripts;
  return {
    manifestPath,
    scripts: scripts && typeof scripts === "object" && !Array.isArray(scripts) ? scripts : undefined,
  };
}

function assertDeclaredScript(
  manifestPath: string,
  scripts: Record<string, unknown> | undefined,
  name: string,
  runner = "npm",
) {
  const scriptBody = scripts && Object.hasOwn(scripts, name) ? scripts[name] : undefined;
  if (typeof scriptBody !== "string" || !scriptBody.trim()) {
    throw new Error(`${runner} script "${name}" is not declared in ${manifestPath}`);
  }
}

function checkJsonTestResults(command: string, check: JsonResultCheck, root: string, cwd: string): string {
  const jest = check.kind === "jest-json";
  const runner = jest ? "Jest" : "Vitest";
  const reporterFlag = jest ? "--json" : "--reporter=json";
  const expectedTests = check.expectedTests?.map(({ path, fullName }) => ({
    path: relative(cwd, resolve(root, path)).split(sep).join("/"),
    fullName,
  }));
  const identityArgument = expectedTests ? ` ${shellArgument(JSON.stringify(expectedTests))}` : "";
  return [
    "(",
    "  test_report=$(mktemp) || exit 1",
    "  trap 'rm -f \"$test_report\"' 0",
    `  ${command} ${reporterFlag} --outputFile="$test_report" &&`,
    `  node --input-type=commonjs - "$test_report" ${check.minimumPassed} ${runner}${identityArgument} <<'CHECK_TEST_RESULTS'`,
    'const [file, minimum, runner, expectedTestsJson] = process.argv.slice(2);',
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
    ...(expectedTests ? [
      'const { resolve } = require("node:path");',
      'const suites = Array.isArray(result.testResults) ? result.testResults : [];',
      'const missing = JSON.parse(expectedTestsJson).filter(({ path, fullName }) =>',
      '  !suites.some((suite) => typeof suite?.name === "string" && resolve(suite.name) === resolve(path) &&',
      '    Array.isArray(suite.assertionResults) && suite.assertionResults.some((test) =>',
      '      test?.status === "passed" && test.fullName === fullName',
      '    )',
      '  )',
      ');',
      'if (missing.length) {',
      '  for (const { path, fullName } of missing) {',
      '    console.error(`Expected test did not pass in ${path}: ${fullName}`);',
      '  }',
      '  process.exit(1);',
      '}',
    ] : []),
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
  directory: string, inventory: Evidence, brief: Brief, output: string, renderOptions?: RenderOptions,
) {
  if (renderOptions?.strict && brief.formatVersion !== 3) {
    throw new Error("Strict mode requires formatVersion 3.");
  }
  const copy = labels[brief.locale ?? "en"];
  const blockedCommand = (command: string) => `**${copy.commandBlocked}** ${inlineCode(command)}`;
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
  const guardedTests = new Map<string, string>();
  const guardedTestSafety = new Map<string, string>();
  const locale = brief.locale ?? "en";

  function inspectDeclaredScripts(
    cwd: string,
    calls: Array<{ runner: string; name: string }>,
    strict: boolean,
  ): string[] {
    const bodies: string[] = [];
    let packageScripts: ReturnType<typeof readPackageScripts>;
    for (const call of calls) {
      try {
        packageScripts ??= readPackageScripts(cwd, gitRoot, true);
      } catch (error) {
        if (strict) throw error;
        break;
      }
      if (!packageScripts) continue;
      if (strict) {
        assertDeclaredScript(packageScripts.manifestPath, packageScripts.scripts, call.name, call.runner);
      }
      const body = packageScripts.scripts && Object.hasOwn(packageScripts.scripts, call.name)
        ? packageScripts.scripts[call.name]
        : undefined;
      if (typeof body === "string" && body.trim()) bodies.push(body);
    }
    return bodies;
  }

  function showCommand(item: StartupCommand | FirstTaskTest,
    options?: { startup?: { rows: string[]; blocked: boolean }; resultCheck?: JsonResultCheck }): {
      lines: string[];
      safetyGuardLine?: string;
    } {
    const cwd = validateCommandDirectory(root, gitRoot, item.cwd);
    const { startup, resultCheck } = options ?? {};
    const strict = Boolean(renderOptions?.strict);
    let command: string;
    let resolvedScriptBodies: string[] = [];
    if (typeof item.command === "string") {
      resolvedScriptBodies = inspectDeclaredScripts(cwd, declaredScriptCalls(item.command), strict);
      command = item.command;
    } else {
      const packageScripts = readPackageScripts(cwd, gitRoot, false)!;
      assertDeclaredScript(packageScripts.manifestPath, packageScripts.scripts, item.command.name, "npm");
      const body = packageScripts.scripts?.[item.command.name];
      if (typeof body === "string" && body.trim()) resolvedScriptBodies = [body];
      const args = item.command.args.length || resultCheck !== undefined
        ? ["--", ...item.command.args.map(shellArgument)] : [];
      command = ["npm", "run", item.command.name, ...args].join(" ");
    }

    const assessment = inspectCommandSafety(command, resolvedScriptBodies);
    validateCommandSafetyDeclaration(command, item, assessment, { strict });
    const safetyNotice = formatCommandSafetyLine(item, locale, escapeMarkdown);
    const safetyGuardLine = safetyNotice?.guardRequired ? safetyNotice.line : undefined;

    const details = [
      claim(item), "", `**${copy.workingDirectory}** ${escapeMarkdown(item.cwd === "." ? copy.root : item.cwd)}`, "",
      ...(startup?.rows.length ? [`**${copy.beforeCommand}**`, "", ...startup.rows, ""] : []),
      ...(safetyNotice ? [safetyNotice.line, ""] : []),
    ];
    if (startup?.blocked) {
      return { lines: [...details, blockedCommand(command), ""], safetyGuardLine };
    }

    const script = resultCheck ? checkJsonTestResults(command, resultCheck, root, cwd) : command;
    if (resultCheck && "id" in item && item.id) guardedTests.set(item.id, script);
    if (safetyGuardLine && "id" in item && item.id) guardedTestSafety.set(item.id, safetyGuardLine);
    const fence = "~".repeat(Math.max(3, ...Array.from(script.matchAll(/~+/g), ([run]) => run.length + 1)));
    return { lines: [...details, `${fence}sh`, script, fence, ""], safetyGuardLine };
  }

  const fileProducers = new Map<string, number>();
  const requiredSetupSteps = new Set<number>();
  const startupSteps: Array<{
    command: string;
    commandLine: string;
    safetyGuardLine?: string;
    links: Map<string, { producer: number; count: number }>;
  }> = [];

  function showStartupCommand(item: StartupCommand, stepNumber?: number): string[] {
    const links = new Map<string, { producer: number; count: number }>();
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
        requiredSetupSteps.add(producer);
        links.set(reference, { producer, count: (links.get(reference)?.count ?? 0) + 1 });
      }
      const request = requirement.askTeam && status !== "present" && producer === undefined
        ? ` · **${copy.askTeam}** ${escapeMarkdown(requirement.askTeam)}` : "";
      return {
        row: `- **${kind} · ${state}**${file}${preparation} · ${claim(requirement)}${request}`,
        blocked: (status === "missing" && producer === undefined) || status === "unavailable",
      };
    });
    const blocked = checks.some((check) => check.blocked);
    const commandLine = blocked ? blockedCommand(item.command) : item.command;
    const { lines: commandLines, safetyGuardLine } = showCommand(item, {
      startup: { rows: checks.map(({ row }) => row), blocked },
    });
    startupSteps.push({ command: item.command, commandLine, safetyGuardLine, links });
    if (stepNumber === undefined || !item.creates?.length) return commandLines;

    if (!blocked) {
      for (const path of item.creates) {
        if (!fileProducers.has(path)) fileProducers.set(path, stepNumber);
      }
    }
    return [startupAnchor(stepNumber), "", `### ${copy.setupStep} ${stepNumber}`, "", ...commandLines];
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
  const testsById = new Map(
    firstTask?.tests.flatMap((test) => (test.id ? [[test.id, test]] : [])) ?? [],
  );
  const testGaps = separateTests ? firstTask?.criteria.flatMap(({ verification }, index) =>
    verification.kind === "missing"
      ? [`<a id="first-task-gap-${index + 1}"></a>`, "", escapeMarkdown(verification.reason), ""]
      : []) ?? [] : [];

  function verifyFirstTaskCriteria() {
    if (!firstTask) return;
    const testFiles = (refs: Citation[]) => refs.flatMap(({ path }) => files.get(path)?.kind === "test" ? [path] : []);
    if (renderOptions?.strict) {
      for (const test of firstTask.tests) {
        const check = test.resultCheck;
        if (!check || check.kind === "summary") continue;
        if (!check.expectedTests?.length) {
          throw new Error(`Strict mode requires expectedTests for first-task test "${test.id}" (${check.kind}).`);
        }
        const citedFiles = testFiles(test.evidence);
        for (const { path } of check.expectedTests) {
          if (!citedFiles.includes(path)) {
            throw new Error(`First-task test "${test.id}" must cite expectedTests file "${path}" in its test evidence.`);
          }
        }
      }
    }
    for (const [index, criterion] of firstTask.criteria.entries()) {
      if (criterion.verification.kind !== "tests") continue;
      const criterionFiles = testFiles(criterion.evidence);
      if (!criterionFiles.length) {
        throw new Error(
          `First-task criterion ${index + 1} verifies with tests and must cite a test file in evidence.`,
        );
      }
      for (const id of criterion.verification.ids) {
        const test = testsById.get(id);
        if (!test) continue;
        const citedFiles = testFiles(test.evidence);
        if (!citedFiles.length) {
          throw new Error(
            `First-task test "${id}" referenced by criterion ${index + 1} must cite a test file in evidence.`,
          );
        }
        if (renderOptions?.strict) {
          const check = test.resultCheck;
          const expected = check?.kind === "summary" ? undefined : check?.expectedTests;
          const verifiedFiles = expected?.map(({ path }) => path) ?? citedFiles;
          if (!criterionFiles.some((path) => verifiedFiles.includes(path))) {
            throw new Error(
              `First-task criterion ${index + 1} must cite a test file verified by its linked test "${id}".`,
            );
          }
        }
      }
    }
  }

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
    const { lines: commandLines } = showCommand(test, {
      resultCheck: check?.kind === "summary" ? undefined : check,
    });
    return [
      ...(test.id ? [`<a id="first-task-test-${test.id}"></a>`, "", `#### ${copy.test} ${index + 1}`, ""] : []),
      ...commandLines,
      ...(check?.kind === "summary" ? [`**${copy.testResult}** ${escapeMarkdown(check.expected)}`, ""] : []),
    ];
  }

  verifyFirstTaskCriteria();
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
  return { markdown, provenance, startupSteps, requiredSetupSteps, guardedTests, guardedTestSafety };
}

export function renderReport(
  directory: string, inventory: Evidence, brief: Brief, output: string, options?: RenderOptions,
): string {
  return buildReport(directory, inventory, brief, output, options).markdown;
}

export function verifyFinalReport(
  directory: string,
  inventory: Evidence,
  brief: Brief,
  output: string,
  finalMarkdown: string,
  options?: RenderOptions,
): void {
  const { provenance, startupSteps, requiredSetupSteps, guardedTests, guardedTestSafety } =
    buildReport(directory, inventory, brief, output, options);
  const lines = finalMarkdown.split(/\r?\n/);
  const headerEnd = lines.findIndex((line) => line.startsWith("## "));
  const header = headerEnd < 0 ? lines : lines.slice(0, headerEnd);
  const problems: string[] = [];
  if (!header.includes(provenance)) {
    problems.push(`Restore the generated snapshot header: ${provenance}`);
  }
  if (guardedTests.size || guardedTestSafety.size) {
    const entries = testCommandBlocks(lines);
    for (const [id, script] of guardedTests) {
      const entry = entries.get(id);
      if (entry?.anchors !== 1 || entry.scripts.length !== 1 || entry.scripts[0] !== script) {
        problems.push(`Restore the generated test guard and its anchor for first-task test "${id}".`);
      }
    }
    for (const [id, safetyGuardLine] of guardedTestSafety) {
      const entry = entries.get(id);
      if (!entry || entry.anchors !== 1 || !entry.before.some((line) => line.includes(safetyGuardLine))) {
        problems.push(`Keep the generated command safety warning before first-task test "${id}": ${safetyGuardLine}`);
      }
    }
  }
  if (requiredSetupSteps.size || startupSteps.some((step) => step.safetyGuardLine)) {
    const copy = labels[brief.locale ?? "en"];
    const blocks = startupCommandBlocks(lines, `## ${copy.local}`, copy.commandBlocked);
    const lastMatch = new Map<string, number>();
    const positions = startupSteps.map(({ commandLine }) => {
      const previous = lastMatch.get(commandLine) ?? -1;
      const index = blocks.findIndex((block, index) => index > previous && block.commands.includes(commandLine));
      if (index !== -1) lastMatch.set(commandLine, index);
      return index;
    });
    for (const [index, { command, safetyGuardLine, links }] of startupSteps.entries()) {
      const position = positions[index];
      const before = blocks[position]?.before ?? [];
      const commandLabel = inlineCode(command);
      if (requiredSetupSteps.has(index + 1)) {
        const anchor = startupAnchor(index + 1);
        if (!before.includes(anchor) || lines.filter((line) => line.trim() === anchor).length !== 1) {
          problems.push(`Keep this setup anchor once, in the step before ${commandLabel}: ${anchor}`);
        }
      }
      if (safetyGuardLine && !before.some((line) => line.includes(safetyGuardLine))) {
        problems.push(`Keep the generated command safety warning before ${commandLabel}: ${safetyGuardLine}`);
      }
      for (const [reference, { producer, count }] of links) {
        if (before.filter((line) => line.includes(reference)).length < count) {
          problems.push(`Keep ${count} occurrence(s) of this file preparation link with ${commandLabel}, before the command: ${reference}`);
        } else if (positions[producer - 1] >= position) {
          problems.push(`Place setup step ${producer} before ${commandLabel} so this file can be prepared: ${reference}`);
        }
      }
    }
  }
  if (problems.length) throw new Error(`Final report check failed:\n${problems.join("\n")}`);
}

if (isMainModule(import.meta.url)) {
  entryPoint(() => {
    const [directory, inventoryPath, briefPath, output, ...flags] = process.argv.slice(2);
    const validFlags = new Set(["--check", "--strict"]);
    const flagSet = new Set(flags);
    if (!directory || !inventoryPath || !briefPath || !output ||
        flags.some((flag) => !validFlags.has(flag)) || flagSet.size !== flags.length) {
      throw new Error("Usage: npm run report -- <repo-directory> <evidence.json> <brief.json> <output.md> [--check] [--strict]");
    }
    const inventory = evidenceSchema.parse(JSON.parse(readFileSync(inventoryPath, "utf8")));
    const brief = briefSchema.parse(JSON.parse(readFileSync(briefPath, "utf8")));
    const strict = flagSet.has("--strict");
    if (flagSet.has("--check")) {
      verifyFinalReport(directory, inventory, brief, output, readFileSync(output, "utf8"), { strict });
      console.log(`Verified snapshot header, setup links, and test guards in ${output}`);
      return;
    }
    const report = renderReport(directory, inventory, brief, output, { strict });
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, report);
    console.log(`Wrote onboarding report to ${output}`);
  });
}
