import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const demo = join(root, "examples/order-platform");
const briefPath = join(root, "examples/order-platform-brief.json");
const inventory = join(root, "out/evidence.json");
const brief = JSON.parse(readFileSync(briefPath, "utf8"));
const report = readFileSync(join(root, "out/ONBOARDING.md"), "utf8");
const renderer = join(root, "dist/scripts/render-report.js");
const collector = join(root, "dist/scripts/collect-repo.js");
const freshnessCli = join(root, "dist/scripts/check-freshness.js");
const refreshCli = join(root, "dist/scripts/refresh-brief.js");
const reportPath = join(root, "out/ONBOARDING.md");
const workspace = mkdtempSync(join(tmpdir(), "onboarding-demo-check-"));

function runTool(tool, args, exitCode, message, name) {
  const result = spawnSync(process.execPath, [tool, ...args], { cwd: root, encoding: "utf8" });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  assert.equal(result.status, exitCode, `${name}\n${output}`);
  if (message) assert.match(output, message, name);
  console.log(`${name}: exit ${result.status}`);
  return result.stdout;
}

function check(name, args, exitCode, message) {
  runTool(renderer, args, exitCode, message, name);
}

try {
  const editedBrief = join(workspace, "brief.json");
  const output = join(workspace, "guide.md");
  const missingIdentity = structuredClone(brief);
  delete missingIdentity.firstTask.tests[0].resultCheck.expectedTests;
  writeFileSync(editedBrief, JSON.stringify(missingIdentity));
  check("Missing expectedTests", [demo, inventory, editedBrief, output, "--strict"], 1,
    /requires expectedTests for first-task test "checkout"/);

  const fixture = join(workspace, "fixture");
  const fixtureDemo = join(fixture, "examples/order-platform");
  cpSync(demo, fixtureDemo, { recursive: true });
  cpSync(join(root, "package.json"), join(fixture, "package.json"));
  execFileSync("git", ["init", "--quiet", fixture]);
  writeFileSync(join(fixtureDemo, "src/unrelated.test.ts"),
    'import { expect, test } from "vitest";\ntest("unrelated", () => expect(1).toBe(1));\n');
  const fixtureInventory = join(workspace, "fixture-evidence.json");
  execFileSync(process.execPath, [join(root, "dist/scripts/collect-repo.js"), fixtureDemo, fixtureInventory]);
  const wrongCitation = structuredClone(brief);
  wrongCitation.firstTask.criteria[0].evidence = [{ path: "src/unrelated.test.ts", startLine: 2, endLine: 2 }];
  writeFileSync(editedBrief, JSON.stringify(wrongCitation));
  check("Criterion cites a different test file", [fixtureDemo, fixtureInventory, editedBrief, output, "--strict"], 1,
    /criterion 1 must cite a test file verified by its linked test "checkout"/);

  const guard = report.match(/^~~~sh\n\(\n[\s\S]*?^CHECK_TEST_RESULTS\n\)\n~~~$/m)?.[0];
  assert.ok(guard, "The demo must contain a generated guard");
  const finalCheck = [demo, inventory, briefPath, output, "--check"];
  const polished = report.replace(/^# .+/m, "# Getting started with order checkout")
    .replace("#### Test 1", "#### Verify the checkout cases")
    .replace(guard, () => guard.replace(/^~~~(sh)?$/gm, "```$1"));
  assert.notEqual(polished, report);
  writeFileSync(output, polished);
  check("Polished report with the original guard", [...finalCheck, "--strict"], 0, /Verified .*test guards/);

  const diagnostic = /Restore the generated test guard and its anchor for first-task test "checkout"/;
  for (const [label, edited] of [
    ["Removed test guard", report.replace(guard, "~~~sh\nnpm test -- examples/order-platform/src/checkout.test.ts\n~~~")],
    ["Changed test guard", report.replace(guard, () => guard.replace("process.exit(1);", "process.exit(0);"))],
    ["Test guard hidden in a comment", report.replace(guard, () => `<!--\n${guard}\n-->`)],
  ]) {
    assert.notEqual(edited, report, label);
    writeFileSync(output, edited);
    check(label, finalCheck, 1, diagnostic);
  }

  const unlabeledHighRisk = structuredClone(brief);
  unlabeledHighRisk.localSetup.steps[0].command = "drizzle-kit push";
  writeFileSync(editedBrief, JSON.stringify(unlabeledHighRisk));
  check("Unlabeled high-risk setup command", [demo, inventory, editedBrief, output, "--strict"], 1,
    /Strict mode requires safety metadata/);

  const mislabeledSafe = structuredClone(unlabeledHighRisk);
  mislabeledSafe.localSetup.steps[0].riskLevel = "safe";
  writeFileSync(editedBrief, JSON.stringify(mislabeledSafe));
  check("High-risk command mislabeled safe", [demo, inventory, editedBrief, output, "--strict"], 1,
    /cannot be labeled riskLevel "safe"/);

  const safeLabeled = structuredClone(unlabeledHighRisk);
  safeLabeled.localSetup.steps[0].riskLevel = "caution";
  safeLabeled.localSetup.steps[0].sideEffects = ["db-mutation"];
  safeLabeled.localSetup.steps[0].requiresConfirmation = true;
  writeFileSync(editedBrief, JSON.stringify(safeLabeled));
  check("Labeled high-risk command renders in strict mode", [demo, inventory, editedBrief, output, "--strict"], 0,
    /Wrote onboarding report/);
  const renderedSafety = readFileSync(output, "utf8");
  assert.match(renderedSafety, /\*\*Command safety · Caution\*\* · modifies database · confirm before running/);
  check("Safety warning passes final check", [demo, inventory, editedBrief, output, "--check", "--strict"], 0,
    /Verified .*test guards/);

  writeFileSync(output, renderedSafety.replace(/\*\*Command safety · Caution\*\*[^\n]+/, ""));
  check("Removed command safety warning", [demo, inventory, editedBrief, output, "--check", "--strict"], 1,
    /Keep the generated command safety warning before `drizzle-kit push`/);

  // Freshness & refresh guards: live demo must be FRESH; shifted/stale repos fail under --fail-on-stale.
  runTool(freshnessCli, [demo, inventory, briefPath, reportPath, "--fail-on-stale"], 0,
    /Freshness \(brief\): FRESH/, "Demo brief freshness");
  runTool(freshnessCli, ["--markdown", demo, reportPath, "--fail-on-stale"], 0,
    /Freshness \(markdown\): FRESH/, "Demo markdown freshness");

  const livingRoot = join(workspace, "living-repo");
  const livingScope = join(livingRoot, "examples/order-platform");
  cpSync(demo, livingScope, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", livingRoot, ...args], { stdio: "pipe" });
  git("init", "-b", "main");
  git("add", "examples/order-platform");
  git("-c", "user.name=CI", "-c", "user.email=ci@example.test",
    "-c", "commit.gpgsign=false", "commit", "-m", "Baseline");

  const ev1 = join(workspace, "ev1.json");
  const ev2 = join(workspace, "ev2.json");
  const brief2 = join(workspace, "brief2.json");
  const livingMd = join(workspace, "living-ONBOARDING.md");
  execFileSync(process.execPath, [collector, livingScope, ev1], { cwd: root, stdio: "pipe" });
  execFileSync(process.execPath, [renderer, livingScope, ev1, briefPath, livingMd, "--strict"], { cwd: root, stdio: "pipe" });

  writeFileSync(join(livingScope, "src/checkout.ts"), `// header shift\n${readFileSync(join(livingScope, "src/checkout.ts"), "utf8")}`);
  git("mv", "examples/order-platform/src/checkout.test.ts", "examples/order-platform/src/checkout.spec.ts");
  git("add", "examples/order-platform");
  git("-c", "user.name=CI", "-c", "user.email=ci@example.test",
    "-c", "commit.gpgsign=false", "commit", "-m", "Shift and rename test");

  const driftJson = JSON.parse(runTool(
    freshnessCli,
    [livingScope, ev1, briefPath, livingMd, "--fail-on-stale", "--json"],
    1,
    null,
    "Shifted and renamed repo fails freshness gate",
  ));
  assert.ok(driftJson.summary.shiftedCitations > 0, "Expected shifted citations before refresh");

  const refreshJson = JSON.parse(runTool(
    refreshCli,
    [livingScope, ev1, briefPath, ev2, brief2, "--output", livingMd, "--strict", "--json"],
    0,
    null,
    "Refresh applies byte-verified shifts and re-renders strict guide",
  ));
  assert.equal(refreshJson.canAutoRender, true);
  assert.equal(refreshJson.freshnessAfter, "fresh");
  assert.equal(refreshJson.updatedExpectedTests.length, 2);

  runTool(freshnessCli, [livingScope, ev2, brief2, livingMd, "--fail-on-stale"], 0,
    /Freshness \(brief\): FRESH/, "Refreshed brief passes freshness gate");
  check("Refreshed guide passes final strict check", [livingScope, ev2, brief2, livingMd, "--check", "--strict"], 0,
    /Verified .*test guards/);

  // Section-level Markdown merge CLI check: polish title, edit overview prose, and add custom section before another shift.
  const mergeBaseMd = readFileSync(livingMd, "utf8");
  const polishedMergeMd = `${mergeBaseMd
    .replace("# Order platform onboarding", "# Team Order Guide")
    .replace("Customers submit orders through checkout.", "Customers safely submit orders through checkout.")}\n## Team Notes\nCustom section kept after section merge.\n`;
  writeFileSync(livingMd, polishedMergeMd);
  writeFileSync(join(livingScope, "src/checkout.ts"), `// second header shift\n${readFileSync(join(livingScope, "src/checkout.ts"), "utf8")}`);
  git("add", "examples/order-platform");
  git("-c", "user.name=CI", "-c", "user.email=ci@example.test",
    "-c", "commit.gpgsign=false", "commit", "-m", "Second checkout shift");

  const evMerged = join(workspace, "ev-merged.json");
  const briefMerged = join(workspace, "brief-merged.json");
  const mergeJson = JSON.parse(runTool(
    refreshCli,
    [livingScope, ev2, brief2, evMerged, briefMerged, "--output", livingMd, "--strict", "--json"],
    0,
    null,
    "Refresh performs section-level Markdown merge cleanly",
  ));
  assert.equal(mergeJson.sectionMerged, true);
  assert.deepEqual(mergeJson.mergeConflicts, []);
  const afterMergeMd = readFileSync(livingMd, "utf8");
  assert.match(afterMergeMd, /^# Team Order Guide$/m);
  assert.match(afterMergeMd, /Customers safely submit orders through checkout\./);
  assert.match(afterMergeMd, /## Team Notes/);
  assert.match(afterMergeMd, /checkout\.ts#L6-L12/);
  check("Merged guide passes final strict check", [livingScope, evMerged, briefMerged, livingMd, "--check", "--strict"], 0,
    /Verified .*test guards/);

  // Breaking edit inside cited range + manual Markdown edit must stay protected.
  writeFileSync(
    livingMd,
    readFileSync(livingMd, "utf8").replace("Customers safely submit orders through checkout.", "Customers manually submit orders through checkout."),
  );
  writeFileSync(
    join(livingScope, "src/checkout.ts"),
    readFileSync(join(livingScope, "src/checkout.ts"), "utf8").replace("payment_required", "payment_needed"),
  );
  const brokenJson = JSON.parse(runTool(
    freshnessCli,
    [livingScope, evMerged, briefMerged, livingMd, "--fail-on-stale", "--json"],
    1,
    null,
    "Breaking edit fails freshness gate",
  ));
  assert.equal(brokenJson.overallStatus, "stale");

  const blockedRefresh = JSON.parse(runTool(
    refreshCli,
    [livingScope, evMerged, briefMerged, join(workspace, "ev3.json"), join(workspace, "brief3.json"), "--output", livingMd, "--strict", "--json"],
    0,
    null,
    "Stale refresh preserves manual Markdown edits",
  ));
  assert.equal(blockedRefresh.canAutoRender, false);
  assert.equal(blockedRefresh.manualEditsDetected, true);
  assert.ok(blockedRefresh.pendingReview.some((item) => item.kind === "citation"));
  assert.match(readFileSync(livingMd, "utf8"), /Customers manually submit orders through checkout\./);

  // Live node-test guard CLI verification (runs natively under Node >=22.12 in CI).
  const nodeRepo = join(workspace, "node-repo");
  execFileSync("mkdir", ["-p", join(nodeRepo, "src")]);
  writeFileSync(join(nodeRepo, "package.json"), JSON.stringify({
    name: "ci-node-test",
    scripts: { test: "node --test" },
  }, null, 2) + "\n");
  writeFileSync(join(nodeRepo, "src/calc.test.mjs"), [
    'import { describe, it } from "node:test";',
    'import assert from "node:assert/strict";',
    'describe("Math", () => {',
    '  it("adds numbers", () => assert.equal(1 + 2, 3));',
    '  it.skip("skipped case", () => assert.equal(1, 2));',
    "});",
  ].join("\n") + "\n");
  const nodeGit = (...args) => execFileSync("git", ["-C", nodeRepo, ...args], { stdio: "pipe" });
  nodeGit("init", "-b", "main");
  nodeGit("add", ".");
  nodeGit("-c", "user.name=CI", "-c", "user.email=ci@example.test",
    "-c", "commit.gpgsign=false", "commit", "-m", "Node fixture");
  const nodeEv = join(workspace, "node-ev.json");
  const nodeBrief = join(workspace, "node-brief.json");
  const nodeMd = join(workspace, "NODE_ONBOARDING.md");
  execFileSync(process.execPath, [collector, nodeRepo, nodeEv], { cwd: root, stdio: "pipe" });

  const nb = structuredClone(brief);
  nb.title = "Node test guard fixture";
  nb.overview = { text: "Single calc module tested with node:test.", status: "observed", evidence: [{ path: "package.json", startLine: 1, endLine: 4 }] };
  nb.stack = [{ text: "Node built-in test runner.", status: "observed", evidence: [{ path: "package.json", startLine: 1, endLine: 4 }] }];
  nb.localSetup = {
    prerequisites: [{ text: "Node 22+", status: "observed", evidence: [{ path: "package.json", startLine: 1, endLine: 4 }] }],
    steps: [{ text: "Print package version check", status: "observed", evidence: [{ path: "package.json", startLine: 1, endLine: 4 }], cwd: ".", command: "node -v", riskLevel: "safe", sideEffects: ["none"] }],
    blockers: [],
  };
  nb.firstTask = {
    title: "Verify Math adds numbers",
    goal: "Run node:test guard cleanly",
    files: [{ text: "Open calc test", status: "observed", evidence: [{ path: "src/calc.test.mjs", startLine: 3, endLine: 6 }] }],
    criteria: [{
      text: "Math adds numbers passes under node:test.",
      status: "observed",
      evidence: [{ path: "src/calc.test.mjs", startLine: 4, endLine: 4 }],
      verification: { kind: "tests", ids: ["node_calc"] },
    }],
    tests: [{
      id: "node_calc",
      text: "Run node:test guard",
      status: "observed",
      evidence: [{ path: "src/calc.test.mjs", startLine: 3, endLine: 6 }],
      cwd: ".",
      command: { kind: "npm-script", name: "test", args: ["src/calc.test.mjs"] },
      riskLevel: "safe",
      sideEffects: ["none"],
      resultCheck: {
        kind: "node-test",
        minimumPassed: 1,
        expectedTests: [{ path: "src/calc.test.mjs", fullName: "Math adds numbers" }],
      },
    }],
    blockers: [],
  };
  nb.components = [{ id: "calc", name: "Calc", text: "Calc test", status: "observed", evidence: [{ path: "src/calc.test.mjs", startLine: 1, endLine: 6 }] }];
  nb.connections = [];
  nb.flow = { name: "Run test", steps: [{ from: "calc", to: "calc", text: "Runs test", status: "observed", evidence: [{ path: "src/calc.test.mjs", startLine: 4, endLine: 4 }] }] };
  nb.rules = [];
  nb.features = [];
  nb.firstReads = [];
  nb.openQuestions = [];
  writeFileSync(nodeBrief, JSON.stringify(nb));
  runTool(renderer, [nodeRepo, nodeEv, nodeBrief, nodeMd, "--strict"], 0, /Wrote onboarding report/, "Node-test strict brief renders");
  const nodeGuard = readFileSync(nodeMd, "utf8").match(/^~~~sh\n(\([\s\S]*?^CHECK_TEST_RESULTS\n\))\n~~~$/m)?.[1];
  assert.ok(nodeGuard, "Generated report must contain node-test shell guard");
  const nodeRun = spawnSync("sh", ["-c", nodeGuard], { cwd: nodeRepo, encoding: "utf8" });
  assert.equal(nodeRun.status, 0, nodeRun.stderr);
  assert.match(nodeRun.stdout, /Verified 1 passing tests\./);
  console.log("Node-test live guard passed: exit 0");
  const nodeSkipRun = spawnSync("sh", ["-c", nodeGuard.replace("src/calc.test.mjs", "--test-name-pattern='skipped case' src/calc.test.mjs")], { cwd: nodeRepo, encoding: "utf8" });
  assert.equal(nodeSkipRun.status, 1);
  console.log("Node-test skipped guard rejected: exit 1");

  // Package script body modification check (changedScripts).
  const nodePkgPath = join(nodeRepo, "package.json");
  const nodePkg = JSON.parse(readFileSync(nodePkgPath, "utf8"));
  nodePkg.scripts.test = "node --test src/calc.test.mjs";
  writeFileSync(nodePkgPath, JSON.stringify(nodePkg, null, 2) + "\n");
  const scriptFreshJson = JSON.parse(runTool(
    freshnessCli,
    [nodeRepo, nodeEv, nodeBrief, "--json"],
    0,
    null,
    "Freshness reports modified package script body",
  ));
  assert.deepEqual(scriptFreshJson.evidenceDiff.changedPackages[0].changedScripts, [
    { name: "test", before: "node --test", after: "node --test src/calc.test.mjs" },
  ]);

  // Cross-ecosystem strict guard CLI verification (pytest-junit + go-test-json via executable shims).
  const polyRepo = join(workspace, "poly-repo");
  const shimBin = join(workspace, "shim-bin");
  execFileSync("mkdir", ["-p", join(polyRepo, "api/tests"), join(polyRepo, "go_svc/orders"), shimBin]);
  writeFileSync(join(polyRepo, "api/pyproject.toml"), '[project]\nname = "poly-api"\ndependencies = ["pytest"]\n');
  writeFileSync(join(polyRepo, "api/tests/test_orders.py"), "def test_ok():\n    assert True\n");
  writeFileSync(join(polyRepo, "go_svc/go.mod"), "module example.com/poly\n\ngo 1.23\n");
  writeFileSync(join(polyRepo, "go_svc/orders/orders_test.go"), "package orders\nfunc TestOrder() {}\n");
  const polyGit = (...args) => execFileSync("git", ["-C", polyRepo, ...args], { stdio: "pipe" });
  polyGit("init", "-b", "main");
  polyGit("add", ".");
  polyGit("-c", "user.name=CI", "-c", "user.email=ci@example.test",
    "-c", "commit.gpgsign=false", "commit", "-m", "Poly fixture");

  const polyEv = join(workspace, "poly-ev.json");
  const polyBriefPath = join(workspace, "poly-brief.json");
  const polyMd = join(workspace, "POLY_ONBOARDING.md");
  execFileSync(process.execPath, [collector, polyRepo, polyEv], { cwd: root, stdio: "pipe" });

  const pb = structuredClone(brief);
  pb.title = "Polyglot Py+Go Guard Fixture";
  pb.overview = { text: "Polyglot Python + Go fixture.", status: "observed", evidence: [{ path: "api/pyproject.toml", startLine: 1, endLine: 2 }] };
  pb.stack = [
    { text: "Python API uses pytest.", status: "observed", evidence: [{ path: "api/pyproject.toml", startLine: 1, endLine: 2 }] },
    { text: "Go module defines orders package.", status: "observed", evidence: [{ path: "go_svc/go.mod", startLine: 1, endLine: 3 }] },
  ];
  pb.localSetup = {
    prerequisites: [],
    steps: [{
      text: "Check alembic status",
      status: "observed",
      evidence: [{ path: "api/pyproject.toml", startLine: 1, endLine: 2 }],
      cwd: ".",
      command: "cat api/pyproject.toml",
      riskLevel: "safe",
      sideEffects: ["none"],
    }],
    blockers: [],
  };
  pb.firstTask = {
    title: "Verify Python and Go structured guards",
    goal: "Run pytest-junit and go-test-json guards",
    files: [
      { text: "Open pytest file", status: "observed", evidence: [{ path: "api/tests/test_orders.py", startLine: 1, endLine: 2 }] },
      { text: "Open Go test file", status: "observed", evidence: [{ path: "go_svc/orders/orders_test.go", startLine: 1, endLine: 2 }] },
    ],
    criteria: [
      {
        text: "Pytest case passes under junit guard.",
        status: "observed",
        evidence: [{ path: "api/tests/test_orders.py", startLine: 1, endLine: 2 }],
        verification: { kind: "tests", ids: ["py_check"] },
      },
      {
        text: "Go test passes under go-test-json guard.",
        status: "observed",
        evidence: [{ path: "go_svc/orders/orders_test.go", startLine: 1, endLine: 2 }],
        verification: { kind: "tests", ids: ["go_check"] },
      },
    ],
    tests: [
      {
        id: "py_check",
        text: "Run pytest with junitxml guard",
        status: "observed",
        evidence: [{ path: "api/tests/test_orders.py", startLine: 1, endLine: 2 }],
        cwd: "api",
        command: "pytest",
        riskLevel: "safe",
        sideEffects: ["none"],
        resultCheck: {
          kind: "pytest-junit",
          minimumPassed: 1,
          expectedTests: [{ path: "api/tests/test_orders.py", fullName: "test_ok" }],
        },
      },
      {
        id: "go_check",
        text: "Run go test -json guard",
        status: "observed",
        evidence: [{ path: "go_svc/orders/orders_test.go", startLine: 1, endLine: 2 }],
        cwd: "go_svc",
        command: "go test ./orders",
        riskLevel: "safe",
        sideEffects: ["none"],
        resultCheck: {
          kind: "go-test-json",
          minimumPassed: 1,
          expectedTests: [{ path: "go_svc/orders/orders_test.go", fullName: "TestOrder" }],
        },
      },
    ],
    blockers: [],
  };
  pb.components = [{ id: "svc", name: "Services", text: "Python & Go services", status: "observed", evidence: [{ path: "go_svc/go.mod", startLine: 1, endLine: 3 }] }];
  pb.connections = [];
  pb.flow = { name: "Test flow", steps: [{ from: "svc", to: "svc", text: "Runs checks", status: "observed", evidence: [{ path: "go_svc/go.mod", startLine: 1, endLine: 3 }] }] };
  pb.rules = [];
  pb.features = [];
  pb.firstReads = [];
  pb.openQuestions = [];
  writeFileSync(polyBriefPath, JSON.stringify(pb));
  runTool(renderer, [polyRepo, polyEv, polyBriefPath, polyMd, "--strict"], 0, /Wrote onboarding report/, "Polyglot pytest+go strict brief renders");
  runTool(renderer, [polyRepo, polyEv, polyBriefPath, polyMd, "--check", "--strict"], 0, /Verified/, "Polyglot pytest+go strict check passes");

  writeFileSync(join(shimBin, "pytest"), [
    "#!/usr/bin/env sh",
    "out=''",
    "for arg in \"$@\"; do",
    "  case \"$arg\" in",
    "    --junitxml=*) out=\"${arg#--junitxml=}\" ;;",
    "  esac",
    "done",
    "if [ -z \"$out\" ]; then echo 'missing --junitxml' >&2; exit 2; fi",
    "printf '%s\\n' '<?xml version=\"1.0\"?><testsuites><testsuite name=\"pytest\" errors=\"0\" failures=\"0\" tests=\"1\"><testcase classname=\"tests.test_orders\" name=\"test_ok\"/></testsuite></testsuites>' > \"$out\"",
  ].join("\n") + "\n", { mode: 0o755 });

  writeFileSync(join(shimBin, "go"), [
    "#!/usr/bin/env sh",
    "has_json=0",
    "for arg in \"$@\"; do",
    "  if [ \"$arg\" = \"-json\" ]; then has_json=1; fi",
    "done",
    "if [ \"$has_json\" -ne 1 ]; then echo 'missing -json' >&2; exit 2; fi",
    "printf '%s\\n' '{\"Action\":\"run\",\"Package\":\"example.com/poly/orders\",\"Test\":\"TestOrder\"}' '{\"Action\":\"pass\",\"Package\":\"example.com/poly/orders\",\"Test\":\"TestOrder\"}' '{\"Action\":\"pass\",\"Package\":\"example.com/poly/orders\"}'",
  ].join("\n") + "\n", { mode: 0o755 });

  const polyGuards = [...readFileSync(polyMd, "utf8").matchAll(/^~~~sh\n(\([\s\S]*?^CHECK_TEST_RESULTS\n\))\n~~~$/gm)].map((m) => m[1]);
  assert.equal(polyGuards.length, 2, "Polyglot guide must contain pytest-junit and go-test-json guards");
  const shimEnv = { ...process.env, PATH: `${shimBin}:${process.env.PATH}` };
  const pyGuardRun = spawnSync("sh", ["-c", polyGuards[0]], { cwd: join(polyRepo, "api"), env: shimEnv, encoding: "utf8" });
  assert.equal(pyGuardRun.status, 0, pyGuardRun.stderr);
  assert.match(pyGuardRun.stdout, /Verified 1 passing tests\./);
  console.log("Pytest JUnit shell guard passed: exit 0");

  const goGuardRun = spawnSync("sh", ["-c", polyGuards[1]], { cwd: join(polyRepo, "go_svc"), env: shimEnv, encoding: "utf8" });
  assert.equal(goGuardRun.status, 0, goGuardRun.stderr);
  assert.match(goGuardRun.stdout, /Verified 1 passing tests\./);
  console.log("Go test JSON shell guard passed: exit 0");
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
