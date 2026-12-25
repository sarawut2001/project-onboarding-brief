import { existsSync, readFileSync } from "node:fs";
import { dirname, posix, relative, resolve, sep } from "node:path";
import { parseGoMod } from "./discover-packages.js";
import type { Brief } from "./schema.js";

export type FirstTaskTest = NonNullable<Brief["firstTask"]>["tests"][number];
export type StructuredResultCheck = Exclude<NonNullable<FirstTaskTest["resultCheck"]>, { kind: "summary" }>;

export function shellArgument(value: string): string {
  return /^[\w./:=@+-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

function appendNpmDashDashIfNeeded(command: string): string {
  const trimmed = command.trim();
  if (/^(?:npm|pnpm)\s+(?:test|run(?:-script)?\s+[^\s]+)(?:\s+.*)?$/.test(trimmed) && !/\s--\s/.test(trimmed) && !/\s--$/.test(trimmed)) {
    return `${command} --`;
  }
  return command;
}

function bodyHasNodeTestPositionalArgs(scriptBody: string): boolean {
  if (/[;&|\n]/.test(scriptBody)) return true;
  const testMatch = /\bnode\b[^\n;&|]*\s--test(?:\s|$)/.exec(scriptBody);
  if (!testMatch) return true;
  const tail = scriptBody.slice(testMatch.index + testMatch[0].length).trim();
  if (!tail) return false;
  const tokens = tail.match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok.startsWith("-")) return true;
    // Skip flag value when option uses separate-token syntax (not --opt=val).
    if (!tok.includes("=") && /^--(?:test-reporter|test-reporter-destination|test-name-pattern|test-concurrency|test-timeout|import|require)$/.test(tok)) {
      i++;
    }
  }
  return false;
}

function formatJsonResultGuard(command: string, check: Extract<StructuredResultCheck, { kind: "jest-json" | "vitest-json" }>, root: string, cwd: string): string {
  const jest = check.kind === "jest-json";
  const runner = jest ? "Jest" : "Vitest";
  const reporterFlag = jest ? "--json" : "--reporter=json";
  const expectedTests = toCwdRelativeTests(check.expectedTests, root, cwd);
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

function toCwdRelativeTests(
  expectedTests: Array<{ path: string; fullName: string }> | undefined,
  root: string,
  cwd: string,
) {
  return expectedTests?.map(({ path, fullName }) => ({
    path: relative(cwd, resolve(root, path)).split(sep).join("/"),
    fullName,
  }));
}

function findNearestAnchorDir(
  root: string,
  expectedPath: string,
  markerFiles: readonly string[],
): string | null {
  const absDir = dirname(resolve(root, expectedPath));
  const normalizedRoot = resolve(root);
  let cursor = absDir;

  while (true) {
    if (markerFiles.some((name) => existsSync(resolve(cursor, name)))) {
      return cursor;
    }
    if (cursor === normalizedRoot || dirname(cursor) === cursor) break;
    const parent = dirname(cursor);
    if (!parent.startsWith(normalizedRoot) && parent !== normalizedRoot) break;
    cursor = parent;
  }
  return null;
}

function pytestModuleHintsForRelPath(relPath: string): string[] {
  const clean = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const mod = clean.replace(/\.py$/i, "");
  const raw = [mod];
  if (mod.endsWith("/__init__")) raw.push(mod.slice(0, -"/__init__".length));
  const dots = raw.map((part) => part.split("/").filter(Boolean).join(".")).filter(Boolean);
  const out = new Set(dots);
  for (const d of dots) {
    if (d.startsWith("src.")) out.add(d.slice(4));
  }
  return [...out];
}

function resolvePytestModuleHints(root: string, cwd: string, expectedPath: string): string[] {
  const cwdRel = relative(cwd, resolve(root, expectedPath)).split(sep).join("/");
  const hints = new Set<string>(pytestModuleHintsForRelPath(cwdRel));
  const pytestAnchor = findNearestAnchorDir(root, expectedPath, [
    "pyproject.toml",
    "pytest.ini",
    "setup.cfg",
    "tox.ini",
  ]);
  if (pytestAnchor) {
    const anchorRel = relative(pytestAnchor, resolve(root, expectedPath)).split(sep).join("/");
    for (const h of pytestModuleHintsForRelPath(anchorRel)) hints.add(h);
  }
  return [...hints];
}

function formatJunitXmlGuard(
  command: string,
  check: Extract<StructuredResultCheck, { kind: "bun-junit" | "pytest-junit" }>,
  root: string,
  cwd: string,
): string {
  const mode = check.kind === "bun-junit" ? "bun" : "pytest";
  const runnerLabel = mode === "bun" ? "Bun" : "Pytest";
  const expectedTests = check.expectedTests?.map(({ path, fullName }) => ({
    path: relative(cwd, resolve(root, path)).split(sep).join("/"),
    fullName,
    ...(mode === "pytest" ? { modHints: resolvePytestModuleHints(root, cwd, path) } : {}),
  }));
  const identityArgument = expectedTests ? ` ${shellArgument(JSON.stringify(expectedTests))}` : "";
  const baseCommand = appendNpmDashDashIfNeeded(command);
  const invoke = mode === "bun"
    ? `${baseCommand} --reporter=junit --reporter-outfile="$test_report"`
    : `${baseCommand} --junitxml="$test_report"`;

  return [
    "(",
    "  test_report=$(mktemp) || exit 1",
    "  trap 'rm -f \"$test_report\"' 0",
    `  ${invoke} &&`,
    `  node --input-type=commonjs - "$test_report" ${check.minimumPassed}${identityArgument} <<'CHECK_TEST_RESULTS'`,
    'const [file, minimum, expectedTestsJson] = process.argv.slice(2);',
    `const mode = ${JSON.stringify(mode)};`,
    `const runner = ${JSON.stringify(runnerLabel)};`,
    'let xml;',
    'try {',
    '  xml = require("node:fs").readFileSync(file, "utf8");',
    '} catch {',
    '  console.error(`Could not read ${runner} JUnit XML results.`);',
    '  process.exit(1);',
    '}',
    'const decode = (s) => s.replace(/&#x([0-9a-fA-F]+);|&#(\\d+);|&(quot|apos|lt|gt|amp);/g, (_, hex, dec, name) => {',
    '  if (hex) return String.fromCodePoint(parseInt(hex, 16));',
    '  if (dec) return String.fromCodePoint(parseInt(dec, 10));',
    '  return { quot: \'"\', apos: "\'", lt: "<", gt: ">", amp: "&" }[name];',
    '});',
    'const parseAttrs = (raw) => {',
    '  const attrs = {};',
    '  for (const m of raw.matchAll(/([a-zA-Z_:][\\w:.-]*)="([^"]*)"/g)) attrs[m[1]] = decode(m[2]);',
    '  return attrs;',
    '};',
    'const suiteStack = [];',
    'const cases = [];',
    'let hasRoot = false;',
    'let rootFailed = false;',
    'const tagRe = /<(testsuites|testsuite|testcase)(\\b(?:[^>"\']|"[^"]*"|\'[^\']*\')*?)(?:\\/>|>)|<\\/(testsuite|testcase)>/g;',
    'const tokens = Array.from(xml.matchAll(tagRe));',
    'for (let i = 0; i < tokens.length; i++) {',
    '  const m = tokens[i];',
    '  if (m[3] === "testsuite") {',
    '    suiteStack.pop();',
    '    continue;',
    '  }',
    '  if (m[1] === "testsuites") {',
    '    hasRoot = true;',
    '    const a = parseAttrs(m[2]);',
    '    if (Number(a.failures || 0) > 0 || Number(a.errors || 0) > 0) rootFailed = true;',
    '    continue;',
    '  }',
    '  if (m[1] === "testsuite") {',
    '    const a = parseAttrs(m[2]);',
    '    if (mode === "pytest") {',
    '      hasRoot = true;',
    '      if (Number(a.failures || 0) > 0 || Number(a.errors || 0) > 0) rootFailed = true;',
    '    }',
    '    if (!m[0].endsWith("/>")) {',
    '      suiteStack.push(a.line !== undefined ? a.name : null);',
    '    }',
    '    continue;',
    '  }',
    '  if (m[1] === "testcase") {',
    '    const a = parseAttrs(m[2]);',
    '    let body = "";',
    '    if (!m[0].endsWith("/>")) {',
    '      const start = m.index + m[0].length;',
    '      while (i + 1 < tokens.length && tokens[i + 1][3] !== "testcase") i++;',
    '      const end = i + 1 < tokens.length ? tokens[++i].index : start;',
    '      body = xml.slice(start, end);',
    '    }',
    '    const hasFail = /<(?:failure|error)(?=[\\s/>])/.test(body);',
    '    const hasSkip = /<skipped(?=[\\s/>])/.test(body);',
    '    if (hasFail) rootFailed = true;',
    '    const suites = suiteStack.filter((s) => typeof s === "string" && s.length > 0);',
    '    const fullName = mode === "bun" && a.name ? [...suites, a.name].join(" ") : (a.name || "");',
    '    cases.push({ file: a.file || "", classname: a.classname || "", name: a.name || "", fullName, status: hasFail ? "failed" : hasSkip ? "skipped" : "passed" });',
    '  }',
    '}',
    'const passed = cases.filter((c) => c.status === "passed").length;',
    'if (!hasRoot || rootFailed || passed < Number(minimum)) {',
    '  console.error(`${runner} reported ${passed} passing tests. Expected at least ${minimum} and a successful run.`);',
    '  process.exit(1);',
    '}',
    ...(expectedTests ? [
      'const { resolve } = require("node:path");',
      'const matchesPytestCase = (c, relPath, expectedName, modHints) => {',
      '  if (c.file && resolve(c.file) !== resolve(relPath)) return false;',
      '  if (!c.file && !c.classname) return false;',
      '  let classPartsList = [];',
      '  if (c.classname) {',
      '    for (const mod of modHints || []) {',
      '      if (c.classname === mod) classPartsList.push([]);',
      '      else if (c.classname.startsWith(mod + ".")) classPartsList.push(c.classname.slice(mod.length + 1).split(".").filter(Boolean));',
      '    }',
      '    if (classPartsList.length === 0) return false;',
      '  } else {',
      '    classPartsList.push([]);',
      '  }',
      '  for (const parts of classPartsList) {',
      '    const seq = [...parts, c.name].filter(Boolean);',
      '    if (seq.join(" ") === expectedName || seq.join("::") === expectedName || seq.join(".") === expectedName) return true;',
      '  }',
      '  return false;',
      '};',
      'const missing = JSON.parse(expectedTestsJson).filter(({ path, fullName, modHints }) =>',
      '  !cases.some((c) => {',
      '    if (c.status !== "passed") return false;',
      '    if (mode === "bun") return Boolean(c.file) && resolve(c.file) === resolve(path) && c.fullName === fullName;',
      '    return matchesPytestCase(c, path, fullName, modHints);',
      '  })',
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

function resolveExpectedGoPackageHint(root: string, expectedPath: string): string | null {
  const anchorDir = findNearestAnchorDir(root, expectedPath, ["go.mod"]);
  if (!anchorDir) return null;
  try {
    const { name } = parseGoMod(readFileSync(resolve(anchorDir, "go.mod"), "utf8"));
    if (name) {
      const relDir = relative(anchorDir, dirname(resolve(root, expectedPath))).split(sep).join("/");
      return !relDir || relDir === "." ? name : `${name}/${relDir}`;
    }
  } catch {
    // Ignore unreadable go.mod cleanly.
  }
  return null;
}

function formatGoTestJsonGuard(
  command: string,
  check: Extract<StructuredResultCheck, { kind: "go-test-json" }>,
  root: string,
  cwd: string,
): string {
  const expectedTests = check.expectedTests?.map(({ path, fullName }) => {
    const relPath = relative(cwd, resolve(root, path)).split(sep).join("/");
    const dirRel = posix.dirname(relPath);
    return {
      path: relPath,
      dirRel: dirRel === "." ? "" : dirRel,
      pkgHint: resolveExpectedGoPackageHint(root, path),
      fullName,
    };
  });
  const identityArgument = expectedTests ? ` ${shellArgument(JSON.stringify(expectedTests))}` : "";
  const invoke = `${appendNpmDashDashIfNeeded(command)} -json`;

  return [
    "(",
    "  test_report=$(mktemp) || exit 1",
    "  trap 'rm -f \"$test_report\"' 0",
    "  go_status=0",
    `  ${invoke} > "$test_report" || go_status=$?`,
    `  node --input-type=commonjs - "$test_report" ${check.minimumPassed} "$go_status"${identityArgument} <<'CHECK_TEST_RESULTS'`,
    'const [file, minimum, goStatusRaw, expectedTestsJson] = process.argv.slice(2);',
    'const goStatus = Number(goStatusRaw);',
    'let raw;',
    'try {',
    '  raw = require("node:fs").readFileSync(file, "utf8");',
    '} catch {',
    '  console.error("Could not read go test -json output.");',
    '  process.exit(1);',
    '}',
    'const lines = raw.split(/\\r?\\n/).filter(Boolean);',
    'const statuses = new Map();',
    'const outputs = [];',
    'let anyFail = false;',
    'for (const line of lines) {',
    '  let evt;',
    '  try {',
    '    evt = JSON.parse(line);',
    '  } catch {',
    '    console.error("Could not parse go test -json event line.");',
    '    process.exit(1);',
    '  }',
    '  if (evt.Action === "output" && typeof evt.Output === "string") {',
    '    if (outputs.length < 200) outputs.push(evt.Output);',
    '    continue;',
    '  }',
    '  if (evt.Action === "fail") anyFail = true;',
    '  if (typeof evt.Test === "string" && evt.Test.length > 0 && (evt.Action === "pass" || evt.Action === "fail" || evt.Action === "skip")) {',
    '    const pkg = typeof evt.Package === "string" ? evt.Package : "";',
    '    statuses.set(`${pkg}\\0${evt.Test}`, { pkg, name: evt.Test, status: evt.Action });',
    '  }',
    '}',
    'const allCases = [...statuses.values()];',
    'const hasChild = (pkg, name) => allCases.some((other) => other.pkg === pkg && other.name.startsWith(name + "/"));',
    'const leafPassed = allCases.filter((c) => c.status === "pass" && !hasChild(c.pkg, c.name)).length;',
    'if (goStatus !== 0 || anyFail || allCases.length === 0 || leafPassed < Number(minimum)) {',
    '  if (outputs.length) process.stdout.write(outputs.join(""));',
    '  console.error(`go test reported ${leafPassed} passing leaf tests (exit ${goStatus}). Expected at least ${minimum} passing and 0 failures.`);',
    '  process.exit(1);',
    '}',
    ...(expectedTests ? [
      'const pkgMatches = (pkg, dirRel, pkgHint) => {',
      '  if (pkgHint) return pkg === pkgHint;',
      '  if (!dirRel) return pkg === "command-line-arguments" || pkg.length > 0;',
      '  return pkg === dirRel || pkg.endsWith("/" + dirRel);',
      '};',
      'const matchesExpectedName = (caseName, expectedName) => {',
      '  if (caseName === expectedName) return true;',
      '  if (expectedName.includes(" ")) {',
      '    if (caseName === expectedName.replaceAll(" ", "/") || caseName === expectedName.replace(" ", "/")) return true;',
      '  }',
      '  return false;',
      '};',
      'const missing = JSON.parse(expectedTestsJson).filter(({ dirRel, pkgHint, fullName }) =>',
      '  !allCases.some((c) => {',
      '    if (c.status !== "pass" || !pkgMatches(c.pkg, dirRel, pkgHint)) return false;',
      '    if (!matchesExpectedName(c.name, fullName)) return false;',
      '    return !allCases.some((child) => child.pkg === c.pkg && child.name.startsWith(c.name + "/") && child.status !== "pass");',
      '  })',
      ');',
      'if (missing.length) {',
      '  for (const { path, fullName } of missing) {',
      '    console.error(`Expected test did not pass in ${path}: ${fullName}`);',
      '  }',
      '  process.exit(1);',
      '}',
    ] : []),
    'console.log(`Verified ${leafPassed} passing tests.`);',
    "CHECK_TEST_RESULTS",
    ")",
  ].join("\n");
}

function formatNodeTestGuard(input: {
  command: string;
  rawCommand: FirstTaskTest["command"];
  resolvedScriptBodies: string[];
  check: Extract<StructuredResultCheck, { kind: "node-test" }>;
  root: string;
  cwd: string;
}): string {
  const { command, rawCommand, resolvedScriptBodies, check, root, cwd } = input;
  const expectedTests = toCwdRelativeTests(check.expectedTests, root, cwd);
  const identityArgument = expectedTests ? ` ${shellArgument(JSON.stringify(expectedTests))}` : "";

  const canInsertBeforeArgs = (() => {
    if (typeof rawCommand !== "string") {
      return resolvedScriptBodies.length === 1 && !bodyHasNodeTestPositionalArgs(resolvedScriptBodies[0]);
    }
    const trimmed = rawCommand.trim();
    return /\bnode\s+--test$/.test(trimmed) ||
      (/^(?:npm|pnpm|bun)\s+(?:test|run\s+[^\s]+)$/.test(trimmed) &&
        resolvedScriptBodies.length === 1 &&
        !bodyHasNodeTestPositionalArgs(resolvedScriptBodies[0]));
  })();

  let runLine: string;
  if (canInsertBeforeArgs) {
    const flags = '--test-reporter=spec --test-reporter-destination=stdout --test-reporter="$rep_url" --test-reporter-destination="$test_report"';
    if (typeof rawCommand !== "string") {
      const argsPart = rawCommand.args.length ? " " + rawCommand.args.map(shellArgument).join(" ") : "";
      runLine = `  npm run ${rawCommand.name} -- ${flags}${argsPart} &&`;
    } else {
      runLine = `  ${appendNpmDashDashIfNeeded(command)} ${flags} &&`;
    }
  } else {
    // Package script or direct command already specifies positional test paths: inject reporter cleanly via NODE_OPTIONS.
    // Route unused generator destination to stdout instead of /dev/null: Linux Node 22.24+ fsyncs file destinations and throws EINVAL on /dev/null.
    runLine = `  _POB_TEST_REPORT="$test_report" NODE_OPTIONS="--test-reporter=spec --test-reporter-destination=stdout --test-reporter=\${rep_url} --test-reporter-destination=stdout\${NODE_OPTIONS:+ $NODE_OPTIONS}" ${command} &&`;
  }

  return [
    "(",
    "  test_report=$(mktemp) || exit 1",
    "  rep_base=$(mktemp) || exit 1",
    '  rep_file="${rep_base}.mjs"',
    '  mv "$rep_base" "$rep_file" || exit 1',
    `  trap 'rm -f "$test_report" "$rep_file"' 0`,
    "  cat > \"$rep_file\" <<'POB_NODE_REPORTER'",
    'import { appendFileSync } from "node:fs";',
    "export default async function* (source) {",
    "  const direct = process.env._POB_TEST_REPORT;",
    "  for await (const e of source) {",
    '    if (e.type === "test:start" || e.type === "test:pass" || e.type === "test:fail") {',
    "      const line = JSON.stringify({",
    "        type: e.type,",
    "        data: {",
    "          name: e.data.name,",
    "          file: e.data.file,",
    "          nesting: e.data.nesting,",
    "          kind: e.data.details?.type,",
    "          skip: e.data.skip !== undefined,",
    "          todo: e.data.todo !== undefined,",
    "        },",
    '      }) + "\\n";',
    "      if (direct) appendFileSync(direct, line);",
    "      else yield line;",
    "    }",
    "  }",
    "}",
    "POB_NODE_REPORTER",
    `  rep_url=$(node -p 'require("node:url").pathToFileURL(process.argv[1]).href' "$rep_file") || exit 1`,
    runLine,
    `  node --input-type=commonjs - "$test_report" ${check.minimumPassed}${identityArgument} <<'CHECK_TEST_RESULTS'`,
    'const [file, minimum, expectedTestsJson] = process.argv.slice(2);',
    'let raw;',
    'try {',
    '  raw = require("node:fs").readFileSync(file, "utf8");',
    '} catch {',
    '  console.error("Could not read Node test reporter output.");',
    '  process.exit(1);',
    '}',
    'const lines = raw.split(/\\r?\\n/).filter(Boolean);',
    'const stacks = new Map();',
    'const cases = [];',
    'let failed = 0;',
    'for (const line of lines) {',
    '  let evt;',
    '  try {',
    '    evt = JSON.parse(line);',
    '  } catch {',
    '    console.error("Could not parse Node test reporter line.");',
    '    process.exit(1);',
    '  }',
    '  const d = evt.data || {};',
    '  const f = d.file || "";',
    '  if (evt.type === "test:start") {',
    '    const st = stacks.get(f) || [];',
    '    st.length = d.nesting || 0;',
    '    st[d.nesting || 0] = d.name || "";',
    '    stacks.set(f, st);',
    '  } else if (evt.type === "test:pass" || evt.type === "test:fail") {',
    '    if (d.kind === "suite") continue;',
    '    const st = stacks.get(f) || [];',
    '    const fullName = [...st.slice(0, d.nesting || 0), d.name || ""].filter(Boolean).join(" ");',
    '    if (evt.type === "test:fail") {',
    '      failed++;',
    '      cases.push({ file: f, fullName, status: "failed" });',
    '    } else if (d.skip || d.todo) {',
    '      cases.push({ file: f, fullName, status: "skipped" });',
    '    } else {',
    '      cases.push({ file: f, fullName, status: "passed" });',
    '    }',
    '  }',
    '}',
    'const passed = cases.filter((c) => c.status === "passed").length;',
    'if (failed > 0 || passed < Number(minimum)) {',
    '  console.error(`Node test runner reported ${passed} passing tests and ${failed} failures. Expected at least ${minimum} passing and 0 failures.`);',
    '  process.exit(1);',
    '}',
    ...(expectedTests ? [
      'const { resolve } = require("node:path");',
      'const missing = JSON.parse(expectedTestsJson).filter(({ path, fullName }) =>',
      '  !cases.some((c) => c.status === "passed" && c.file && resolve(c.file) === resolve(path) && c.fullName === fullName)',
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

export function buildStructuredTestGuard(input: {
  command: string;
  rawCommand: FirstTaskTest["command"];
  resolvedScriptBodies: string[];
  check: StructuredResultCheck;
  root: string;
  cwd: string;
}): string {
  const { check } = input;
  if (check.kind === "jest-json" || check.kind === "vitest-json") {
    return formatJsonResultGuard(input.command, check, input.root, input.cwd);
  }
  if (check.kind === "bun-junit" || check.kind === "pytest-junit") {
    return formatJunitXmlGuard(input.command, check, input.root, input.cwd);
  }
  if (check.kind === "go-test-json") {
    return formatGoTestJsonGuard(input.command, check, input.root, input.cwd);
  }
  return formatNodeTestGuard({ ...input, check });
}
