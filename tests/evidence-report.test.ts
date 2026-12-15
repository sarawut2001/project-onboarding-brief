import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectEvidence } from "../scripts/collect-repo.js";
import { renderReport, verifyFinalReport } from "../scripts/render-report.js";
import { briefSchema } from "../scripts/schema.js";

const exampleBrief = briefSchema.parse(
  JSON.parse(readFileSync(new URL("../examples/order-platform-brief.json", import.meta.url), "utf8")),
);
const tempPaths: string[] = [];

function sampleRepo() {
  const root = mkdtempSync(join(tmpdir(), "onboarding-"));
  tempPaths.push(root);
  const scope = join(root, "examples", "sample");
  cpSync(new URL("../examples/order-platform", import.meta.url), scope, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
  git("init", "-b", "main");
  git("add", "examples/sample");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "commit.gpgsign=false", "commit", "-m", "Fixture snapshot");
  return { root, scope };
}

afterEach(() => {
  for (const path of tempPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("repository evidence and onboarding report", () => {
  it("scopes Git metadata and resolves relative TypeScript imports with line references", () => {
    const { root, scope } = sampleRepo();
    writeFileSync(join(root, "sibling.ts"), "export function unrelated() {}\n");
    const inventory = collectEvidence(scope);

    expect(inventory.snapshot).toMatchObject({ branch: "main", scope: "examples/sample", dirty: false });
    expect(inventory.snapshot.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(inventory.files.some(({ path }) => path === "sibling.ts")).toBe(false);
    expect(inventory.imports).toContainEqual({
      source: { path: "src/demo.ts", startLine: 1, endLine: 1 },
      specifier: "./checkout.js",
      target: "src/checkout.ts",
      typeOnly: false,
    });
    expect(inventory.declarations).toContainEqual({
      source: { path: "src/checkout.ts", startLine: 4, endLine: 12 },
      name: "checkout",
      kind: "function",
    });
  });

  it("resolves inherited Nx aliases and gives a matching spec config its own mappings", () => {
    const { root, scope } = sampleRepo();
    const write = (path: string, contents: string) => {
      const file = join(scope, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents);
    };
    write("tsconfig.base.json", `{
      // This workspace uses JSON with comments.
      "compilerOptions": {
        "baseUrl": ".",
        "paths": {
          "@shared/*": ["./missing/*", "./libs/*/src"],
          "@shared/preferred": ["./libs/common/src/exact.ts"],
          "@outside": ["../outside.ts"]
        }
      }
    }`);
    writeFileSync(join(root, "outside.ts"), "export {};");
    write("libs/common/src/index.ts", "export {};");
    write("libs/common/src/exact.ts", "export {};");
    write("libs/preferred/src/index.ts", "export {};");
    write("apps/client/tsconfig.json", '{"extends":"../../tsconfig.base.json","files":[]}');
    write("apps/client/tsconfig.app.json",
      '{"extends":"./tsconfig.json","include":["src/**/*.ts"],"exclude":["**/*.spec.ts"]}');
    write("apps/client/tsconfig.spec.json", `{
      "extends": "./tsconfig.json",
      "include": ["src/**/*.spec.ts"],
      "compilerOptions": {"paths": {"@shared/common": ["./libs/common/src/exact.ts"]}}
    }`);
    write("apps/client/src/main.ts", `import "@shared/common";
import "@shared/preferred";
import "libs/common/src";
import "@outside";
import "package-without-local-source";`);
    write("apps/client/src/main.spec.ts", 'import "@shared/common";');

    const { imports } = collectEvidence(scope);
    const targets = (path: string) => Object.fromEntries(imports
      .filter((edge) => edge.source.path === path)
      .map(({ specifier, target }) => [specifier, target]));
    expect(targets("apps/client/src/main.ts")).toEqual({
      "@shared/common": "libs/common/src/index.ts",
      "@shared/preferred": "libs/common/src/exact.ts",
      "libs/common/src": "libs/common/src/index.ts",
      "@outside": null,
      "package-without-local-source": null,
    });
    expect(targets("apps/client/src/main.spec.ts")).toEqual({
      "@shared/common": "libs/common/src/exact.ts",
    });
  });

  it("keeps relative import evidence when tsconfig has malformed path mappings", () => {
    const { scope } = sampleRepo();
    writeFileSync(join(scope, "tsconfig.json"), '{"compilerOptions":{"paths":{"@bad":null}}}');
    writeFileSync(join(scope, "src", "bad-import.ts"), 'import "@bad";\nimport "./checkout.js";');

    const { imports } = collectEvidence(scope);
    expect(imports.filter((edge) => edge.source.path === "src/bad-import.ts")
      .map(({ specifier, target }) => [specifier, target])).toEqual([
      ["@bad", null],
      ["./checkout.js", "src/checkout.ts"],
    ]);
  });

  it("omits ignored files, dotenv files and symlinks to sources outside the scope", () => {
    const { root, scope } = sampleRepo();
    writeFileSync(join(scope, ".gitignore"), "ignored.ts\n");
    writeFileSync(join(scope, "ignored.ts"), "export const ignored = true;\n");
    mkdirSync(join(scope, ".env.local"));
    writeFileSync(join(scope, ".env.local", "config.ts"), "export const config = true;\n");
    writeFileSync(join(root, "external.ts"), "export function external() {}\n");
    symlinkSync(join(root, "external.ts"), join(scope, "linked.ts"));

    const inventory = collectEvidence(scope);
    expect(inventory.snapshot.dirty).toBe(true);
    expect(inventory.files.map(({ path }) => path)).not.toContain("linked.ts");
    expect(inventory.files.some(({ path }) => path === "ignored.ts" || path.startsWith(".env."))).toBe(false);
    expect(inventory.skipped.map(({ path }) => path)).toContain("linked.ts");
  });

  it("links to the scoped source and keeps rollout unknown for the refund preview", () => {
    const { root, scope } = sampleRepo();
    const report = renderReport(scope, collectEvidence(scope), exampleBrief, join(root, "out", "guide.md"));
    expect(report).toContain("../examples/sample/src/checkout.ts#L4-L10");
    expect(report).toContain("sequenceDiagram");
    expect(report).toMatch(/^\| Refund quote preview \|.*\| Unknown \| Unknown \| Unknown \|$/m);
  });

  it("puts local setup and the first task before architecture with cited commands", () => {
    const { root, scope } = sampleRepo();
    const brief = { ...exampleBrief, locale: "th" as const, features: [] };
    const inventory = collectEvidence(scope);
    const output = join(root, "out", "guide.md");
    const report = renderReport(scope, inventory, brief, output);

    expect(report.indexOf("## วิธีรันในเครื่อง")).toBeGreaterThan(report.indexOf("## รู้จักโปรเจกต์ในหนึ่งนาที"));
    expect(report.indexOf("## เริ่มงานแรก")).toBeLessThan(report.indexOf("## เทคโนโลยีและส่วนประกอบ"));
    expect(report).toContain("npm test -- examples/order-platform/src/checkout.test.ts");
    expect(report).toContain("../examples/sample/README.md#L18");
    expect(report).toContain("รายงานนี้ไม่มีผลรันเทสต์");
    expect(report).toContain("### เทสต์เดิมที่รันได้เลย");
    expect(report).toContain('--reporter=json --outputFile="$test_report"');
    expect(report).toContain('"$test_report" 2 Vitest');
    expect(report).toContain("[เทสต์ 1](#first-task-test-checkout)");
    expect(report).toContain('<a id="first-task-test-checkout"></a>');
    expect(report).not.toContain("## สถานะฟีเจอร์");

    const stale = structuredClone(brief);
    stale.firstTask!.tests[0].evidence[0].endLine = 999;
    expect(() => renderReport(scope, inventory, stale, output)).toThrow("Citation outside the inventory");
  });

  it("rejects invalid command directories and allows a parent within the Git working tree", () => {
    const { root, scope } = sampleRepo();
    const external = mkdtempSync(join(tmpdir(), "onboarding-external-"));
    tempPaths.push(external);
    symlinkSync(external, join(scope, "external"), "dir");
    execFileSync("git", ["init", "-q", join(scope, "nested")], { stdio: "pipe" });
    const inventory = collectEvidence(scope);
    const brief = structuredClone(exampleBrief);
    const output = join(root, "guide.md");
    expect(() => renderReport(scope, inventory, brief, output)).not.toThrow();

    const scenarios = [
      ["README.md", "missing or is not a directory"],
      ["does-not-exist", "missing or is not a directory"],
      ["does-not-exist/..", "missing or is not a directory"],
      ["../../..", "outside the Git repository"],
      ["external", "outside the Git repository"],
      ["nested", "different Git working tree"],
      [root, "must be a relative path"],
    ];
    for (const [cwd, error] of scenarios) {
      brief.localSetup!.steps[0].cwd = cwd;
      expect(() => renderReport(scope, inventory, brief, output)).toThrow(error);
    }
  });

  it("blocks a startup command when its required file is missing and reports what to request", () => {
    const { root, scope } = sampleRepo();
    const brief = structuredClone(exampleBrief);
    const step = brief.localSetup!.steps[0];
    const source = step.evidence;
    step.command = "docker compose up -d database";
    step.requirements = [
      {
        kind: "file", path: "docker-compose.yml", text: "Defines the local database.",
        status: "observed", evidence: source, askTeam: "The local Compose file.",
      },
      {
        kind: "service", text: "Docker Engine and the external volume.",
        status: "observed", evidence: source, askTeam: "How to provision the volume.",
      },
      {
        kind: "configuration", text: "Set DB_USER and DB_PASSWORD in the environment.",
        status: "observed", evidence: source, askTeam: "Local database credentials.",
      },
    ];
    writeFileSync(join(root, ".gitignore"), "docker-compose.yml\n");
    const inventory = collectEvidence(scope);
    const output = join(root, "out", "guide.md");
    const render = () => renderReport(scope, inventory, briefSchema.parse(brief), output);
    const blocked = render();
    expect(blocked).toContain("**File · missing** `docker-compose.yml`");
    expect(blocked).toContain("**Ask the team for** The local Compose file.");
    expect(blocked).toContain("**Service or resource · confirm locally** · Docker Engine");
    expect(blocked).toContain("**Configuration · confirm locally** · Set DB\\_USER");
    expect(blocked).toContain("**Command blocked by a required file** `docker compose up -d database`");
    expect(blocked).not.toContain("~~~sh\ndocker compose up -d database");
    expect(blocked).not.toContain("#startup-step-");
    expect(() => verifyFinalReport(scope, inventory, briefSchema.parse(brief), output, blocked)).not.toThrow();

    const compose = join(root, "docker-compose.yml");
    writeFileSync(compose, "private-local-value\n");
    const present = render();
    expect(present).toContain("**File · found** `docker-compose.yml`");
    expect(present).toContain("~~~sh\ndocker compose up -d database\n~~~");
    expect(present).not.toContain("The local Compose file.");
    expect(present).not.toContain("private-local-value");

    rmSync(compose);
    const external = mkdtempSync(join(tmpdir(), "onboarding-compose-"));
    tempPaths.push(external);
    writeFileSync(join(external, "compose.yml"), "services: {}\n");
    symlinkSync(join(external, "compose.yml"), compose);
    expect(render()).toContain("**File · could not verify** `docker-compose.yml`");
    expect(render()).toContain("**Command blocked by a required file**");
  });

  it("links missing files to an earlier setup step that can create them", () => {
    const { root, scope } = sampleRepo();
    const brief = structuredClone(exampleBrief);
    const step = brief.localSetup!.steps[0];
    const requirement = {
      kind: "file" as const, path: ".env", text: "Compose loads local settings.", status: "observed" as const,
      evidence: step.evidence, askTeam: "The local settings file.",
    };
    const prepare = {
      ...step, command: "cp .env.example .env", creates: [".env"],
      requirements: [{ ...requirement, path: ".env.example", askTeam: "The environment template." }],
    };
    const compose = { ...step, command: "docker compose up -d", requirements: [requirement] };
    brief.localSetup!.steps = [prepare, compose];
    brief.localSetup!.verification = { ...compose, command: "docker compose ps" };
    const template = join(root, ".env.example");
    writeFileSync(template, "PORT=3000\n");
    const inventory = collectEvidence(scope);
    const output = join(root, "guide.md");
    const render = () => renderReport(scope, inventory, briefSchema.parse(brief), output);

    const planned = render();
    expect(planned).toContain('<a id="startup-step-1"></a>\n\n### Setup step 1');
    expect(planned).toContain("**File · prepare first** `.env` · [Complete setup step 1 first](#startup-step-1)");
    expect(planned).toContain("~~~sh\ndocker compose up -d\n~~~");
    expect(planned).not.toContain("The local settings file.");

    const anchor = '<a id="startup-step-1"></a>';
    const reference = "`.env` · [Complete setup step 1 first](#startup-step-1)";
    const polished = planned.replace(/^# .+/m, "# Local onboarding guide")
      .replace("### Setup step 1", "### Create the environment file")
      .replace(/^\- \*\*File · prepare first\*\* (.+)$/m, "| Prerequisite |\n| --- |\n| $1 |")
      .replace("~~~sh\ncp .env.example .env\n~~~", "```bash\ncp .env.example .env\n```");
    const check = (markdown: string) => verifyFinalReport(scope, inventory, briefSchema.parse(brief), output, markdown);
    expect(() => check(polished)).not.toThrow();
    expect(() => check(polished.replace(inventory.snapshot.commit!, inventory.snapshot.commit!.slice(0, 7))))
      .toThrow("Restore the generated snapshot header");
    expect(() => check(polished.replace(anchor, ""))).toThrow("Keep this setup anchor once");
    expect(() => check(polished.replace(reference, "`.env`"))).toThrow("with `docker compose up -d`");

    const wrongAnchor = polished.replace(`${anchor}\n\n`, "")
      .replace("### Check that it is running", `${anchor}\n\n### Check that it is running`);
    expect(() => check(wrongAnchor)).toThrow("in the step before `cp .env.example .env`");
    const wrongLink = polished.replace(reference, "`.env`")
      .replace("~~~sh\ndocker compose ps", `- ${reference}\n\n~~~sh\ndocker compose ps`);
    expect(() => check(wrongLink)).toThrow("with `docker compose up -d`");

    brief.localSetup!.steps = [compose, prepare];
    expect(render()).toContain("**Command blocked by a required file** `docker compose up -d`");
    brief.localSetup!.steps = [prepare, compose];
    rmSync(template);
    expect(render()).toContain("**Command blocked by a required file** `docker compose up -d`");

    writeFileSync(join(root, ".env"), "PORT=3000\n");
    expect(render()).toContain("**File · found** `.env`");
    expect(render()).not.toContain("[Complete setup step 1 first]");
  });

  it("requires verifiable first-task criteria in new briefs and accepts legacy inputs", () => {
    expect(() => briefSchema.parse({ ...exampleBrief, localSetup: undefined })).toThrow("Version 3 requires local setup");
    expect(() => briefSchema.parse({ ...exampleBrief, firstTask: undefined })).toThrow("Version 3 requires first-task acceptance criteria");
    expect(() => briefSchema.parse({ ...exampleBrief, formatVersion: undefined, localSetup: undefined, firstTask: undefined })).not.toThrow();

    const brief = structuredClone(exampleBrief);
    const test = brief.firstTask!.tests[0];
    delete test.resultCheck;
    expect(() => briefSchema.parse(brief)).toThrow("Version 3 requires a result check");
    brief.formatVersion = 2;
    expect(() => briefSchema.parse(brief)).not.toThrow();
    const criterion = brief.firstTask!.criteria[0];
    criterion.verification = { kind: "tests", ids: ["unknown"] };
    expect(() => briefSchema.parse(brief)).toThrow("Unknown first-task test ID: unknown");

    criterion.verification = { kind: "missing", reason: "The edge case has no test yet." };
    brief.firstTask!.tests = [];
    const { root, scope } = sampleRepo();
    const report = renderReport(scope, collectEvidence(scope), briefSchema.parse(brief), join(root, "guide.md"));
    expect(report).toContain("Test gap** The edge case has no test yet.");
    expect(report).not.toContain("#first-task-test-");
  });

  it("looks for the selected npm test script in the command working directory", () => {
    const { root, scope } = sampleRepo();
    const brief = structuredClone(exampleBrief);
    const test = brief.firstTask!.tests[0];
    test.cwd = "../..";
    test.command = { kind: "npm-script", name: "test:api", args: [] };
    test.resultCheck = { kind: "summary", expected: "Look for at least one passing test." };
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { "test:api": "vitest run" } }));
    const inventory = collectEvidence(scope);
    const render = () => renderReport(scope, inventory, briefSchema.parse(brief), join(root, "guide.md"));

    expect(render()).toContain("~~~sh\nnpm run test:api\n~~~");
    test.resultCheck = { kind: "jest-json", minimumPassed: 1 };
    expect(render()).toContain('npm run test:api -- --json --outputFile="$test_report"');
    test.resultCheck = { kind: "vitest-json", minimumPassed: 1 };
    expect(render()).toContain('npm run test:api -- --reporter=json --outputFile="$test_report"');
    test.cwd = ".";
    expect(() => render()).toThrow('npm script "test:api" is not declared in examples/sample/package.json');
  });

  it.skipIf(process.platform === "win32")("checks the expected Jest file and case as well as the passing count", () => {
    const { root, scope } = sampleRepo();
    const brief = structuredClone(exampleBrief);
    const task = brief.firstTask!;
    task.tests[0].cwd = ".";
    task.tests[0].command = { kind: "npm-script", name: "test:api", args: ["--testNamePattern", "team's retry"] };
    const expectedPath = "src/checkout.test.ts";
    const expectedName = "checkout team's retry";
    task.tests[0].resultCheck = {
      kind: "jest-json", minimumPassed: 2,
      expectedTests: [{ path: expectedPath, fullName: expectedName }],
    };
    task.criteria.push({
      ...task.criteria[0],
      text: "A second pending attempt also leaves the queue empty.",
      verification: { kind: "missing", reason: "Add a case that checks two consecutive pending attempts." },
    });
    const manifestPath = join(scope, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.scripts = { ...manifest.scripts, "test:api": "node jest-fixture.cjs" };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    writeFileSync(join(scope, "jest-fixture.cjs"), [
      'if (process.argv[2] !== "--testNamePattern" || process.argv[3] !== "team\'s retry") process.exit(23);',
      'const flag = process.argv.find((argument) => argument.startsWith("--outputFile="));',
      'if (process.env.POB_JEST_RESULT) {',
      '  require("node:fs").writeFileSync(flag.slice("--outputFile=".length), process.env.POB_JEST_RESULT);',
      '}',
    ].join("\n"));

    const report = renderReport(scope, collectEvidence(scope), briefSchema.parse(brief), join(root, "guide.md"));
    const [existing, toAdd] = report.split("### Existing tests you can run now")[1].split("### Tests to add");
    expect(report).toContain("[Test 1](#first-task-test-checkout)");
    expect(report).toContain("[Test to add](#first-task-gap-2)");
    expect(toAdd).toContain('<a id="first-task-gap-2"></a>');
    expect(toAdd).toContain("Add a case that checks two consecutive pending attempts.");
    expect(toAdd).not.toContain("~~~sh");
    const script = existing.match(/~~~sh\n([\s\S]+?)\n~~~/)![1];
    const run = (result: string) => spawnSync("sh", ["-c", script], {
      cwd: scope, encoding: "utf8", env: { ...process.env, POB_JEST_RESULT: result },
    });

    const result = (name: string, fullName: string) => JSON.stringify({
      success: true,
      numPassedTests: 2,
      testResults: [{ name, assertionResults: [
        { fullName, status: "passed" },
        { fullName: "shipping paid order", status: "passed" },
      ] }],
    });
    const absolutePath = join(realpathSync(scope), expectedPath);
    const passed = run(result(absolutePath, expectedName));
    expect(passed.status, passed.stderr).toBe(0);
    expect(passed.stdout).toContain("Verified 2 passing tests.");
    expect(run(result(expectedPath, expectedName)).status).toBe(0);
    for (const incorrect of [
      result(join(realpathSync(scope), "other", expectedPath), expectedName),
      result(absolutePath, "checkout team's initial attempt"),
    ]) {
      const wrong = run(incorrect);
      expect(wrong.status).toBe(1);
      expect(wrong.stderr).toContain(`Expected test did not pass in ${expectedPath}: ${expectedName}`);
    }
    const skipped = run('{"success":true,"numPassedTests":0,"numPendingTests":2}');
    expect(skipped.status).toBe(1);
    expect(skipped.stderr).toContain("Jest reported 0 passing tests. Expected at least 2");
    expect(run('{"success":true,"numPassedTests":1}').status).toBe(1);
    expect(run('{"success":false,"numPassedTests":2}').status).toBe(1);
    expect(run("").stderr).toContain("Could not read Jest JSON results.");
  });

  it("cites Angular templates, CSV fixtures, and shell scripts as text evidence", () => {
    const { root, scope } = sampleRepo();
    writeFileSync(join(scope, "checkout.component.html"), '<button (click)="submit()">Checkout</button>\n');
    writeFileSync(join(scope, "sample.csv"), "id,payment\r\nA1,paid\r\n");
    writeFileSync(join(scope, "entrypoint.sh"), "#!/bin/sh\nexit 41\n");

    const inventory = collectEvidence(scope);
    expect(inventory.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "checkout.component.html", kind: "template", lineCount: 1 }),
      expect.objectContaining({ path: "sample.csv", kind: "fixture", lineCount: 2 }),
      expect.objectContaining({ path: "entrypoint.sh", kind: "script", lineCount: 2 }),
    ]));

    const brief = structuredClone(exampleBrief);
    brief.firstReads = [
      { text: "See the checkout binding.", status: "observed",
        evidence: [{ path: "checkout.component.html", startLine: 1, endLine: 1 }] },
      { text: "See the sample order.", status: "observed",
        evidence: [{ path: "sample.csv", startLine: 1, endLine: 2 }] },
      { text: "See the entrypoint.", status: "observed",
        evidence: [{ path: "entrypoint.sh", startLine: 1, endLine: 2 }] },
    ];
    const output = join(root, "out", "guide.md");
    const report = renderReport(scope, inventory, brief, output);
    expect(report).toContain("../examples/sample/checkout.component.html#L1");
    expect(report).toContain("../examples/sample/sample.csv#L1-L2");
    expect(report).toContain("../examples/sample/entrypoint.sh#L1-L2");

    writeFileSync(join(scope, "entrypoint.sh"), "#!/bin/sh\nexit 42\n");
    expect(() => renderReport(scope, inventory, brief, output))
      .toThrow("Evidence changed: entrypoint.sh");
  });

  it("collects and validates evidence for Nx projects and the Angular proxy", () => {
    const { root, scope } = sampleRepo();
    const configs = {
      "nx.json": '{\n  "defaultBase": "main"\n}\n',
      "apps/client/project.json": '{\n  "name": "client"\n}\n',
      "apps/client/proxy.conf.json": '{\n  "/api": {"target": "http://localhost:3333"}\n}\n',
    };
    mkdirSync(join(scope, "apps", "client"), { recursive: true });
    for (const [path, text] of Object.entries(configs)) writeFileSync(join(scope, path), text);
    writeFileSync(join(scope, "apps", "client", "other.json"), "{}\n");

    const inventory = collectEvidence(scope);
    expect(inventory.files).toEqual(expect.arrayContaining(Object.entries(configs).map(([path, text]) => ({
      path, kind: "config", lineCount: 3, sha256: createHash("sha256").update(text).digest("hex"),
    }))));
    expect(inventory.files.some(({ path }) => path === "apps/client/other.json")).toBe(false);

    const brief = structuredClone(exampleBrief);
    brief.firstReads = Object.keys(configs).map((path) => ({
      text: "See the workspace configuration.", status: "observed",
      evidence: [{ path, startLine: 2, endLine: 3 }],
    }));
    const output = join(root, "out", "guide.md");
    const report = renderReport(scope, inventory, brief, output);
    for (const path of Object.keys(configs)) expect(report).toContain(`../examples/sample/${path}#L2-L3`);

    brief.firstReads[2].evidence[0].endLine = 4;
    expect(() => renderReport(scope, inventory, brief, output))
      .toThrow("Citation outside the inventory: apps/client/proxy.conf.json:2-4");
    brief.firstReads[2].evidence[0].endLine = 3;

    const proxy = "apps/client/proxy.conf.json";
    writeFileSync(join(scope, proxy), configs[proxy].replace("3333", "4444"));
    expect(() => renderReport(scope, inventory, brief, output))
      .toThrow("Evidence changed: apps/client/proxy.conf.json");
  });

  it("collects safe workspace, runtime, env-template, and runner configs while keeping secret dotenv files excluded", () => {
    const { scope } = sampleRepo();
    const safeFiles = {
      ".env.example": "PORT=3000\n",
      ".env.sample": "API_KEY=changeme\n",
      ".env.template": "DB_URL=postgres://localhost/app\n",
      ".nvmrc": "22.12.0\n",
      ".node-version": "22.12.0\n",
      "angular.json": '{"version":1}\n',
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
      "Makefile": "test:\n\tnpm test\n",
      "jest.preset.js": "module.exports = {};\n",
      "vitest.config.mjs": "export default {};\n",
      "next.config.cjs": "module.exports = {};\n",
    };
    for (const [path, contents] of Object.entries(safeFiles)) writeFileSync(join(scope, path), contents);
    writeFileSync(join(scope, "next.config.ts"), "export default {};\n");
    writeFileSync(join(scope, ".env"), "SECRET=1\n");
    writeFileSync(join(scope, ".env.dev"), "SECRET=2\n");
    writeFileSync(join(scope, ".env.example.local"), "SECRET=3\n");

    const inventory = collectEvidence(scope);
    for (const path of Object.keys(safeFiles)) {
      expect(inventory.files).toEqual(expect.arrayContaining([
        expect.objectContaining({ path, kind: "config" }),
      ]));
    }
    expect(inventory.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "next.config.ts", kind: "source" }),
    ]));
    for (const secretPath of [".env", ".env.dev", ".env.example.local"]) {
      expect(inventory.files.some(({ path }) => path === secretPath)).toBe(false);
    }
  });

  it("renders a strict brief citing an npm lockfile, Nest CLI config, and e2e spec", () => {
    const { root, scope } = sampleRepo();
    const lockfile = "package-lock.json";
    const config = "nest-cli.json";
    const e2e = "src/app.e2e-spec.ts";
    writeFileSync(join(scope, lockfile), '{\n  "lockfileVersion": 3\n}\n');
    writeFileSync(join(scope, config), '{\n  "sourceRoot": "src"\n}\n');
    cpSync(join(scope, "src/checkout.test.ts"), join(scope, e2e));

    const inventory = collectEvidence(scope);
    expect(inventory.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: lockfile, kind: "manifest", lineCount: 3 }),
      expect.objectContaining({ path: config, kind: "config", lineCount: 3 }),
      expect.objectContaining({ path: e2e, kind: "test" }),
    ]));

    const brief = structuredClone(exampleBrief);
    brief.localSetup!.steps[0].evidence = [
      { path: lockfile, startLine: 2, endLine: 2 },
      { path: config, startLine: 2, endLine: 2 },
    ];
    const assertion = { path: e2e, startLine: 16, endLine: 23 };
    brief.firstTask!.criteria[0].evidence = [assertion];
    const test = brief.firstTask!.tests[0];
    test.evidence = [assertion];
    test.command = `npm test -- examples/sample/${e2e}`;
    const check = test.resultCheck;
    if (check?.kind === "vitest-json") {
      check.expectedTests = check.expectedTests!.map((expected) => ({ ...expected, path: e2e }));
    }

    const report = renderReport(scope, inventory, brief, join(root, "guide.md"), { strict: true });
    expect(report).toContain(`${lockfile}#L2`);
    expect(report).toContain(`${config}#L2`);
    expect(report).toContain(`${e2e}#L16-L23`);

    test.evidence.push({ path: "src/checkout.test.ts", startLine: 16, endLine: 23 });
    brief.firstTask!.criteria[0].evidence = [test.evidence[1]];
    expect(() => renderReport(scope, inventory, brief, join(root, "guide.md"), { strict: true }))
      .toThrow('First-task criterion 1 must cite a test file verified by its linked test "checkout".');
    test.evidence = [test.evidence[1]];
    expect(() => renderReport(scope, inventory, brief, join(root, "guide.md"), { strict: true }))
      .toThrow(`First-task test "checkout" must cite expectedTests file "${e2e}" in its test evidence.`);
  });

  it("rejects test-verified criteria without test file citations on criterion or referenced test", () => {
    const { root, scope } = sampleRepo();
    const inventory = collectEvidence(scope);
    const output = join(root, "guide.md");

    const missingCriterionTest = structuredClone(exampleBrief);
    missingCriterionTest.firstTask!.criteria[0].evidence = [{ path: "README.md", startLine: 1, endLine: 3 }];
    expect(() => renderReport(scope, inventory, missingCriterionTest, output))
      .toThrow("First-task criterion 1 verifies with tests and must cite a test file in evidence.");

    const missingLinkedTestCitation = structuredClone(exampleBrief);
    missingLinkedTestCitation.firstTask!.tests[0].evidence = [{ path: "README.md", startLine: 1, endLine: 3 }];
    expect(() => renderReport(scope, inventory, missingLinkedTestCitation, output))
      .toThrow('First-task test "checkout" referenced by criterion 1 must cite a test file in evidence.');
  });

  it("enforces formatVersion 3 in strict mode while preserving legacy compatibility", () => {
    const { root, scope } = sampleRepo();
    const inventory = collectEvidence(scope);
    const output = join(root, "out", "guide.md");
    const legacy = { ...structuredClone(exampleBrief), formatVersion: 2 as const };
    const v1 = { ...structuredClone(exampleBrief), formatVersion: undefined, localSetup: undefined, firstTask: undefined };

    expect(() => renderReport(scope, inventory, legacy, output)).not.toThrow();
    expect(() => renderReport(scope, inventory, v1, output)).not.toThrow();
    expect(() => renderReport(scope, inventory, legacy, output, { strict: true }))
      .toThrow("Strict mode requires formatVersion 3.");
    expect(() => renderReport(scope, inventory, v1, output, { strict: true }))
      .toThrow("Strict mode requires formatVersion 3.");

    const report = renderReport(scope, inventory, exampleBrief, output, { strict: true });
    expect(() => verifyFinalReport(scope, inventory, exampleBrief, output, report, { strict: true })).not.toThrow();
    expect(() => verifyFinalReport(scope, inventory, legacy, output, report, { strict: true }))
      .toThrow("Strict mode requires formatVersion 3.");

    for (const kind of ["jest-json", "vitest-json"] as const) {
      const countOnly = structuredClone(exampleBrief);
      countOnly.firstTask!.tests[0].resultCheck = { kind, minimumPassed: 1 };
      const oldReport = renderReport(scope, inventory, countOnly, output);
      expect(oldReport).toContain("const passed = result?.numPassedTests;");
      expect(() => verifyFinalReport(scope, inventory, countOnly, output, oldReport)).not.toThrow();
      expect(() => renderReport(scope, inventory, countOnly, output, { strict: true }))
        .toThrow(`Strict mode requires expectedTests for first-task test "checkout" (${kind}).`);
    }
  });

  it("validates package script names in string startup and test commands under strict mode", () => {
    const { root, scope } = sampleRepo();
    writeFileSync(join(root, "package.json"), JSON.stringify({
      scripts: { build: "tsc", "check:runtime": "node check.js" },
    }));
    const inventory = collectEvidence(scope);
    const output = join(root, "out", "guide.md");

    const validBrief = structuredClone(exampleBrief);
    validBrief.localSetup!.steps[0].command = 'echo "npm run fake" && NODE_ENV=local bun run check:runtime';
    expect(() => renderReport(scope, inventory, validBrief, output, { strict: true })).not.toThrow();

    const missingStartup = structuredClone(exampleBrief);
    missingStartup.localSetup!.steps[0].command = "npm run missing-script";
    expect(() => renderReport(scope, inventory, missingStartup, output, { strict: true }))
      .toThrow('npm script "missing-script" is not declared in package.json');

    const missingTestScript = structuredClone(exampleBrief);
    missingTestScript.firstTask!.tests[0].command = "NODE_ENV=local bun run missing-check";
    expect(() => renderReport(scope, inventory, missingTestScript, output, { strict: true }))
      .toThrow('bun script "missing-check" is not declared in package.json');
  });

  it("rejects stale source lines even if both snapshots are already dirty", () => {
    const { root, scope } = sampleRepo();
    writeFileSync(join(scope, "untracked.md"), "The scope was already dirty.\n");
    const inventory = collectEvidence(scope);
    const checkout = join(scope, "src/checkout.ts");
    writeFileSync(checkout, "\n" + readFileSync(checkout, "utf8"));
    expect(() => renderReport(scope, inventory, exampleBrief, join(root, "guide.md")))
      .toThrow("Evidence changed: src/checkout.ts");
  });

  it("rejects a citation outside the indexed line range", () => {
    const { root, scope } = sampleRepo();
    const brief = structuredClone(exampleBrief);
    brief.overview.evidence[0].endLine = 999;
    expect(() => renderReport(scope, collectEvidence(scope), brief, join(root, "guide.md")))
      .toThrow("Citation outside the inventory: README.md:3-999");
  });
});
