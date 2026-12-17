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

  // Breaking edit inside cited range + manual Markdown edit must stay protected.
  writeFileSync(
    livingMd,
    readFileSync(livingMd, "utf8").replace("Customers submit orders through checkout.", "Customers manually submit orders through checkout."),
  );
  writeFileSync(
    join(livingScope, "src/checkout.ts"),
    readFileSync(join(livingScope, "src/checkout.ts"), "utf8").replace("payment_required", "payment_needed"),
  );
  const brokenJson = JSON.parse(runTool(
    freshnessCli,
    [livingScope, ev2, brief2, livingMd, "--fail-on-stale", "--json"],
    1,
    null,
    "Breaking edit fails freshness gate",
  ));
  assert.equal(brokenJson.overallStatus, "stale");

  const blockedRefresh = JSON.parse(runTool(
    refreshCli,
    [livingScope, ev2, brief2, join(workspace, "ev3.json"), join(workspace, "brief3.json"), "--output", livingMd, "--strict", "--json"],
    0,
    null,
    "Stale refresh preserves manual Markdown edits",
  ));
  assert.equal(blockedRefresh.canAutoRender, false);
  assert.equal(blockedRefresh.manualEditsDetected, true);
  assert.ok(blockedRefresh.pendingReview.some((item) => item.kind === "citation"));
  assert.match(readFileSync(livingMd, "utf8"), /Customers manually submit orders through checkout\./);
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
