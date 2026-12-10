import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const report = readFileSync(new URL("../out/ONBOARDING.md", import.meta.url), "utf8");
const existing = report.split("### Existing tests you can run now\n")[1];
assert.ok(existing, "The demo report must list existing tests");
const block = existing.match(/^~~~sh\n([\s\S]+?)\n~~~$/m)?.[1];
assert.ok(block, "The demo report must contain a test shell block");

const selector = "npm test -- examples/order-platform/src/checkout.test.ts";
assert.ok(block.includes(`${selector} --reporter=json`), "The block must select the checkout suite");

const cases = [
  {
    name: "Correct file and cases",
    script: block,
    exitCode: 0,
    message: /Verified 2 passing tests\./,
  },
  {
    name: "Two other tests pass",
    script: block.replace(selector, () =>
      "npm test -- tests/evidence-report.test.ts --testNamePattern='scopes Git metadata|resolves inherited Nx aliases'"),
    exitCode: 1,
    message: /Expected test did not pass in examples\/order-platform\/src\/checkout\.test\.ts:/,
  },
  {
    name: "All expected tests skipped",
    script: block.replace(selector, () => `${selector} --testNamePattern='^__no_checkout_test_matches__$'`),
    exitCode: 1,
    message: /Vitest reported 0 passing tests/,
  },
];

for (const { name, script, exitCode, message } of cases) {
  const result = spawnSync("sh", ["-c", script], { cwd: root, encoding: "utf8", timeout: 90_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, exitCode, `${name}\n${result.stdout}${result.stderr}`);
  assert.match(`${result.stdout}${result.stderr}`, message, name);
  console.log(`${name}: exit ${result.status}`);
}
