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
const workspace = mkdtempSync(join(tmpdir(), "onboarding-demo-check-"));

function check(name, args, exitCode, message) {
  const result = spawnSync(process.execPath, [renderer, ...args], { cwd: root, encoding: "utf8" });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  assert.equal(result.status, exitCode, `${name}\n${output}`);
  assert.match(output, message, name);
  console.log(`${name}: exit ${result.status}`);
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
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
