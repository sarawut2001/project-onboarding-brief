import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkFreshness, checkMarkdownFreshness } from "../scripts/check-freshness.js";
import { collectEvidence } from "../scripts/collect-repo.js";
import { inspectCommandSafety, validateCommandSafetyDeclaration } from "../scripts/command-safety.js";
import { diffEvidence } from "../scripts/diff-evidence.js";
import { refreshBrief } from "../scripts/refresh-brief.js";
import { renderReport, verifyFinalReport } from "../scripts/render-report.js";
import { isMainModule } from "../scripts/repository.js";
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
      "bunfig.toml": "[install]\nexact = true\n",
      "Makefile": "test:\n\tnpm test\n",
      "jest.preset.js": "module.exports = {};\n",
      "jest.config.cjs": "module.exports = {};\n",
      "vitest.config.mjs": "export default {};\n",
      "vitest.config.ts": "export default {};\n",
      "vitest.config.e2e.ts": "export default {};\n",
      "playwright.config.ts": "export default {};\n",
      "drizzle.config.ts": "export default {};\n",
      "eslint.config.mjs": "export default [];\n",
      "next.config.cjs": "module.exports = {};\n",
      "next.config.ts": "export default {};\n",
    };
    for (const [path, contents] of Object.entries(safeFiles)) writeFileSync(join(scope, path), contents);
    writeFileSync(join(scope, ".env"), "SECRET=1\n");
    writeFileSync(join(scope, ".env.dev"), "SECRET=2\n");
    writeFileSync(join(scope, ".env.example.local"), "SECRET=3\n");

    const inventory = collectEvidence(scope);
    for (const path of Object.keys(safeFiles)) {
      expect(inventory.files).toEqual(expect.arrayContaining([
        expect.objectContaining({ path, kind: "config" }),
      ]));
    }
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

  it("discovers multi-subproject Bun packages, lockfiles, and oversized/binary lockfiles safely", () => {
    const { root, scope } = sampleRepo();
    writeFileSync(join(scope, "package.json"), JSON.stringify({
      name: "portal-root",
      private: true,
      packageManager: "bun@1.4.2",
    }));
    mkdirSync(join(scope, "backend"), { recursive: true });
    mkdirSync(join(scope, "frontend"), { recursive: true });
    writeFileSync(join(scope, "backend/package.json"), JSON.stringify({
      name: "portal-backend",
      scripts: { dev: "bun --watch src/index.ts", "db:setup": "bun src/scripts/setup-db.ts" },
      dependencies: { elysia: "1.4.30", "drizzle-orm": "0.45.3" },
    }));
    writeFileSync(join(scope, "backend/bun.lock"), '{\n  "lockfileVersion": 1\n}\n');
    writeFileSync(join(scope, "frontend/package.json"), JSON.stringify({
      name: "portal-frontend",
      scripts: { dev: "bun --bun next dev", build: "next build" },
      dependencies: { next: "16.4.2", react: "19.3.0" },
    }));
    writeFileSync(join(scope, "frontend/bun.lockb"), Buffer.from([0x00, 0x01, 0x02]));
    mkdirSync(join(scope, "sub"), { recursive: true });
    writeFileSync(join(scope, "sub/package.json"), JSON.stringify({ name: "symlinked-lock" }));
    writeFileSync(join(root, "outside.lockb"), Buffer.from([0x00, 0x09]));
    symlinkSync(join(root, "outside.lockb"), join(scope, "sub/bun.lockb"));

    const inventory = collectEvidence(scope);
    expect(inventory.packageManagers).toEqual(["bun"]);
    expect(inventory.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "backend/bun.lock", kind: "manifest", lineCount: 3 }),
    ]));
    expect(inventory.skipped).toEqual(expect.arrayContaining([
      { path: "frontend/bun.lockb", reason: "File is not plain text" },
      { path: "sub/bun.lockb", reason: "Expected a regular file without symlinks" },
    ]));
    expect(inventory.packages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: "sub/package.json",
        lockfiles: [],
        detectedManagers: [],
        workspaceRole: "standalone-subproject",
      }),
    ]));
    expect(inventory.packages).toEqual(expect.arrayContaining([
      {
        path: "backend/package.json",
        directory: "backend",
        name: "portal-backend",
        packageManagerField: null,
        detectedManagers: ["bun"],
        lockfiles: ["backend/bun.lock"],
        workspaceRole: "standalone-subproject",
        hasWorkspaces: false,
        scriptNames: ["dev", "db:setup"],
        scripts: {
          "db:setup": "bun src/scripts/setup-db.ts",
          dev: "bun --watch src/index.ts",
        },
        frameworks: ["drizzle", "elysia"],
      },
      {
        path: "frontend/package.json",
        directory: "frontend",
        name: "portal-frontend",
        packageManagerField: null,
        detectedManagers: ["bun"],
        lockfiles: ["frontend/bun.lockb"],
        workspaceRole: "standalone-subproject",
        hasWorkspaces: false,
        scriptNames: ["dev", "build"],
        scripts: {
          build: "next build",
          dev: "bun --bun next dev",
        },
        frameworks: ["next", "react"],
      },
      {
        path: "package.json",
        directory: ".",
        name: "portal-root",
        packageManagerField: "bun@1.4.2",
        detectedManagers: ["bun"],
        lockfiles: [],
        workspaceRole: "root",
        hasWorkspaces: false,
        scriptNames: [],
        scripts: {},
        frameworks: [],
      },
    ]));

    // Workspace glob matching + oversized (>256 KiB) lockfile preservation + pnpm/yarn lockfiles.
    writeFileSync(join(scope, "package.json"), JSON.stringify({
      name: "mono",
      workspaces: ["apps/*"],
    }));
    writeFileSync(join(scope, "package-lock.json"), "x".repeat(260 * 1024));
    mkdirSync(join(scope, "apps/api"), { recursive: true });
    mkdirSync(join(scope, "tools/cli"), { recursive: true });
    writeFileSync(join(scope, "apps/api/package.json"), JSON.stringify({
      name: "@mono/api",
      dependencies: { "@nestjs/core": "11.0.0" },
      devDependencies: { vitest: "4.0.0" },
    }));
    writeFileSync(join(scope, "apps/api/pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(scope, "tools/cli/package.json"), JSON.stringify({ name: "standalone-cli" }));
    writeFileSync(join(scope, "tools/cli/yarn.lock"), "# yarn lockfile v1\n");

    const mono = collectEvidence(scope);
    expect(mono.packageManagers).toEqual(["bun", "npm", "pnpm", "yarn"]);
    expect(mono.skipped).toEqual(expect.arrayContaining([
      { path: "package-lock.json", reason: "File exceeds 256 KiB" },
    ]));
    expect(mono.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "apps/api/pnpm-lock.yaml", kind: "manifest" }),
      expect.objectContaining({ path: "tools/cli/yarn.lock", kind: "manifest" }),
    ]));
    expect(mono.packages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: "package.json",
        workspaceRole: "workspace-root",
        lockfiles: ["package-lock.json"],
        detectedManagers: ["npm"],
      }),
      expect.objectContaining({
        path: "apps/api/package.json",
        workspaceRole: "workspace-member",
        frameworks: ["nestjs", "vitest"],
        detectedManagers: ["pnpm"],
      }),
      expect.objectContaining({
        path: "tools/cli/package.json",
        workspaceRole: "standalone-subproject",
        detectedManagers: ["yarn"],
      }),
    ]));
  });

  it("indexes JS/ESM/CJS sources, tests, declarations, and require() calls while filtering minified assets", () => {
    const { scope } = sampleRepo();
    mkdirSync(join(scope, "src/shared"), { recursive: true });
    writeFileSync(join(scope, "tsconfig.json"), JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: { "@shared/*": ["src/shared/*"] },
      },
    }));
    writeFileSync(join(scope, "vitest.config.ts"), "export default {};\n");
    writeFileSync(join(scope, "src/bundle.min.js"), "function minified(){}\n");
    writeFileSync(join(scope, "src/format.mjs"), "export function formatTotal(n) { return String(n); }\n");
    writeFileSync(join(scope, "src/helper.cjs"), "function help() { return 1; }\nmodule.exports = { help };\n");
    writeFileSync(join(scope, "src/shared/math.js"), "export function add(a, b) { return a + b; }\n");
    writeFileSync(join(scope, "src/entry.js"), [
      'import { formatTotal } from "./format.mjs";',
      'const { help } = require("./helper.cjs");',
      'const math = require("@shared/math");',
      'const resolvedOnly = require.resolve("./helper.cjs");',
      "export function runEntry(dynamicName) {",
      "  const ignored = require(dynamicName);",
      "  return formatTotal(help() + math.add(1, 2));",
      "}",
      "export class EntryWorker {}",
    ].join("\n"));
    writeFileSync(join(scope, "src/entry.test.js"), 'import { runEntry } from "./entry";\n');

    const withJs = collectEvidence(scope);
    expect(withJs.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "vitest.config.ts", kind: "config" }),
      expect.objectContaining({ path: "src/format.mjs", kind: "source" }),
      expect.objectContaining({ path: "src/helper.cjs", kind: "source" }),
      expect.objectContaining({ path: "src/entry.js", kind: "source" }),
      expect.objectContaining({ path: "src/entry.test.js", kind: "test" }),
    ]));
    expect(withJs.files.some(({ path }) => path === "src/bundle.min.js")).toBe(false);

    const entryImports = withJs.imports.filter(({ source }) => source.path === "src/entry.js");
    expect(entryImports).toEqual([
      {
        source: { path: "src/entry.js", startLine: 1, endLine: 1 },
        specifier: "./format.mjs",
        target: "src/format.mjs",
        typeOnly: false,
      },
      {
        source: { path: "src/entry.js", startLine: 2, endLine: 2 },
        specifier: "./helper.cjs",
        target: "src/helper.cjs",
        typeOnly: false,
      },
      {
        source: { path: "src/entry.js", startLine: 3, endLine: 3 },
        specifier: "@shared/math",
        target: "src/shared/math.js",
        typeOnly: false,
      },
    ]);
    expect(withJs.imports).toContainEqual({
      source: { path: "src/entry.test.js", startLine: 1, endLine: 1 },
      specifier: "./entry",
      target: "src/entry.js",
      typeOnly: false,
    });
    expect(withJs.declarations).toEqual(expect.arrayContaining([
      { source: { path: "src/entry.js", startLine: 5, endLine: 8 }, name: "runEntry", kind: "function" },
      { source: { path: "src/entry.js", startLine: 9, endLine: 9 }, name: "EntryWorker", kind: "class" },
      { source: { path: "src/helper.cjs", startLine: 1, endLine: 1 }, name: "help", kind: "function" },
    ]));

    const withoutJs = collectEvidence(scope, { includeJs: false });
    expect(withoutJs.files.some(({ path }) => path === "src/entry.js" || path === "src/entry.test.js")).toBe(false);
    expect(withoutJs.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "vitest.config.ts", kind: "config" }),
    ]));
  });

  it("accepts optional command safety metadata while rejecting contradictory declarations", () => {
    const valid = structuredClone(exampleBrief);
    valid.localSetup!.steps[0] = {
      ...valid.localSetup!.steps[0],
      riskLevel: "caution",
      sideEffects: ["db-mutation"],
      requiresConfirmation: true,
      safetyNote: "Applies schema changes to the local database.",
    };
    valid.localSetup!.verification = {
      text: "Check schema ownership without mutating state.",
      status: "observed",
      evidence: valid.localSetup!.steps[0].evidence,
      cwd: ".",
      command: "npm test",
      riskLevel: "safe",
      sideEffects: ["none"],
    };
    valid.firstTask!.tests[0] = {
      ...valid.firstTask!.tests[0],
      riskLevel: "safe",
      sideEffects: ["none"],
      requiresConfirmation: false,
    };
    expect(() => briefSchema.parse(valid)).not.toThrow();

    const { root, scope } = sampleRepo();
    expect(() => renderReport(scope, collectEvidence(scope), briefSchema.parse(valid), join(root, "guide.md"), {
      strict: true,
    })).not.toThrow();

    const safeWithDb = structuredClone(valid);
    safeWithDb.localSetup!.steps[0].riskLevel = "safe";
    expect(() => briefSchema.parse(safeWithDb)).toThrow("Safe commands cannot declare mutating or stateful side effects");

    const destructiveNoConfirm = structuredClone(valid);
    destructiveNoConfirm.localSetup!.steps[0].riskLevel = "destructive";
    destructiveNoConfirm.localSetup!.steps[0].sideEffects = ["resets-data"];
    destructiveNoConfirm.localSetup!.steps[0].requiresConfirmation = false;
    expect(() => briefSchema.parse(destructiveNoConfirm))
      .toThrow("Destructive commands cannot set requiresConfirmation to false");

    const mixedNone = structuredClone(valid);
    mixedNone.localSetup!.steps[0].sideEffects = ["none", "writes-files"];
    expect(() => briefSchema.parse(mixedNone))
      .toThrow("Command sideEffects cannot combine none with other side effects");

    const duplicateEffects = structuredClone(valid);
    duplicateEffects.localSetup!.steps[0].sideEffects = ["writes-files", "writes-files"];
    expect(() => briefSchema.parse(duplicateEffects))
      .toThrow("Command sideEffects must be unique");
  });

  it("extracts Next rewrites, Axios baseURL clients, Elysia/Express chains without Map/Headers false positives", () => {
    const { scope } = sampleRepo();
    const write = (rel: string, content: string) => {
      const target = join(scope, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    };

    write("frontend/tsconfig.json", JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { "@/*": ["./src/*"] } },
    }));
    write("frontend/next.config.ts", [
      "export default function config() {",
      "  const apiUrl = new URL('http://127.0.0.1:4000');",
      "  return {",
      "    rewrites: async () => [{ source: '/api/:path*', destination: `${apiUrl.origin}/api/:path*` }],",
      "    headers: async () => [{ source: '/app-version.json', headers: [] }],",
      "  };",
      "}",
    ].join("\n"));
    write("frontend/src/lib/api.ts", [
      'import axios from "axios";',
      'export const api = axios.create({ baseURL: "/api" });',
      'export function readHeader(headers: Headers) { return headers.get("/api/fake-key"); }',
    ].join("\n"));
    write("frontend/src/features/tickets.ts", [
      'import { api } from "@/lib/api";',
      "export async function loadTickets() {",
      '  await api.get("/helpdesk/tickets");',
      '  await api.post("/helpdesk/tickets", { title: "bug" });',
      '  return fetch("/api/health");',
      "}",
    ].join("\n"));
    write("frontend/src/features/tickets.test.ts", [
      'import { api } from "@/lib/api";',
      'export async function mockCall() { return api.get("/test-only"); }',
    ].join("\n"));
    write("backend/src/modules/helpdesk/routes.ts", [
      'import { Elysia } from "elysia";',
      "export function helpdeskRoutes() {",
      '  return new Elysia({ prefix: "/api/helpdesk" })',
      '    .get("/tickets", () => [])',
      '    .post("/tickets", () => ({ ok: true }));',
      "}",
    ].join("\n"));
    write("backend/src/routes/orders.ts", [
      'import { Router } from "express";',
      "export const ordersRouter = Router();",
      'ordersRouter.get("/:id", (_req, res) => res.json({}));',
    ].join("\n"));
    write("backend/src/app.ts", [
      'import express from "express";',
      'import { ordersRouter } from "./routes/orders.js";',
      "export const expressApp = express();",
      'expressApp.use("/api/orders", ordersRouter);',
    ].join("\n"));

    const inventory = collectEvidence(scope);
    const boundaries = inventory.httpBoundaries!;
    expect(boundaries.proxies).toEqual([
      {
        source: { path: "frontend/next.config.ts", startLine: 4, endLine: 4 },
        framework: "next-rewrite",
        sourcePath: "/api/:path*",
        destination: "${apiUrl.origin}/api/:path*",
      },
    ]);
    expect(boundaries.clientBaseUrls).toEqual([
      {
        source: { path: "frontend/src/lib/api.ts", startLine: 2, endLine: 2 },
        clientName: "api",
        baseUrl: "/api",
      },
    ]);
    expect(boundaries.clientRequests).toEqual([
      {
        source: { path: "frontend/src/features/tickets.ts", startLine: 3, endLine: 3 },
        client: "api",
        method: "GET",
        rawPath: "/helpdesk/tickets",
        baseUrlHint: "/api",
        resolvedPathHint: "/api/helpdesk/tickets",
      },
      {
        source: { path: "frontend/src/features/tickets.ts", startLine: 4, endLine: 4 },
        client: "api",
        method: "POST",
        rawPath: "/helpdesk/tickets",
        baseUrlHint: "/api",
        resolvedPathHint: "/api/helpdesk/tickets",
      },
      {
        source: { path: "frontend/src/features/tickets.ts", startLine: 5, endLine: 5 },
        client: "fetch",
        method: "GET",
        rawPath: "/api/health",
        baseUrlHint: null,
        resolvedPathHint: "/api/health",
      },
    ]);
    expect(boundaries.routes).toEqual(expect.arrayContaining([
      {
        source: { path: "backend/src/modules/helpdesk/routes.ts", startLine: 4, endLine: 4 },
        framework: "elysia",
        method: "GET",
        localPath: "/tickets",
        mountPrefix: "/api/helpdesk",
        fullPathHint: "/api/helpdesk/tickets",
      },
      {
        source: { path: "backend/src/modules/helpdesk/routes.ts", startLine: 5, endLine: 5 },
        framework: "elysia",
        method: "POST",
        localPath: "/tickets",
        mountPrefix: "/api/helpdesk",
        fullPathHint: "/api/helpdesk/tickets",
      },
      {
        source: { path: "backend/src/routes/orders.ts", startLine: 3, endLine: 3 },
        framework: "express",
        method: "GET",
        localPath: "/:id",
        mountPrefix: "/api/orders",
        fullPathHint: "/api/orders/:id",
      },
    ]));
  });

  it("extracts Angular proxy, NestJS global prefixes/versioning/controllers, and Next App Router API routes", () => {
    const { scope } = sampleRepo();
    const write = (rel: string, content: string) => {
      const target = join(scope, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    };

    write("apps/api/package.json", JSON.stringify({ name: "api", dependencies: { "@nestjs/core": "11.0.0" } }));
    write("apps/client/proxy.conf.json", [
      "{",
      '  "/api": {',
      '    "target": "http://0.0.0.0:3333",',
      '    "secure": false',
      "  }",
      "}",
    ].join("\n"));
    write("apps/client/src/import.service.ts", [
      'import { HttpClient } from "@angular/common/http";',
      "export class ImportService {",
      "  constructor(private http: HttpClient) {}",
      "  postImport(dryRun: boolean, data: unknown) {",
      "    return this.http.post(`/api/v1/import?dryRun=${dryRun}`, data);",
      "  }",
      "}",
    ].join("\n"));
    write("apps/api/src/main.ts", [
      "async function bootstrap(app: any, VersioningType: any) {",
      "  app.enableVersioning({ defaultVersion: '1', type: VersioningType.URI });",
      "  app.setGlobalPrefix('api', { exclude: ['.well-known{/*wildcard}'] });",
      "}",
    ].join("\n"));
    write("apps/api/src/import.controller.ts", [
      "@Controller('import')",
      "export class ImportController {",
      "  @Post()",
      "  public async import() { return {}; }",
      "}",
    ].join("\n"));
    write("apps/api/src/well-known.controller.ts", [
      "@Controller('.well-known')",
      "export class WellKnownController {",
      "  @Get('config')",
      "  @Version(VERSION_NEUTRAL)",
      "  public config() { return {}; }",
      "}",
    ].join("\n"));
    write("apps/web/src/app/(portal)/api/status/route.ts", [
      "export async function GET() { return new Response('ok'); }",
      "export const POST = async () => new Response('created');",
    ].join("\n"));

    const inventory = collectEvidence(scope);
    const boundaries = inventory.httpBoundaries!;
    expect(boundaries.proxies).toEqual([
      {
        source: { path: "apps/client/proxy.conf.json", startLine: 2, endLine: 5 },
        framework: "angular-proxy",
        sourcePath: "/api",
        destination: "http://0.0.0.0:3333",
      },
    ]);
    expect(boundaries.appPrefixes).toEqual([
      {
        source: { path: "apps/api/src/main.ts", startLine: 2, endLine: 3 },
        framework: "nestjs",
        directory: "apps/api",
        globalPrefix: "api",
        versionType: "URI",
        defaultVersion: "1",
      },
    ]);
    expect(boundaries.clientRequests).toEqual([
      {
        source: { path: "apps/client/src/import.service.ts", startLine: 5, endLine: 5 },
        client: "this.http",
        method: "POST",
        rawPath: "/api/v1/import?dryRun=${dryRun}",
        baseUrlHint: null,
        resolvedPathHint: "/api/v1/import?dryRun=${dryRun}",
      },
    ]);
    expect(boundaries.routes).toEqual(expect.arrayContaining([
      {
        source: { path: "apps/api/src/import.controller.ts", startLine: 3, endLine: 4 },
        framework: "nestjs",
        method: "POST",
        localPath: "/import",
        mountPrefix: "/api/v1",
        fullPathHint: "/api/v1/import",
      },
      {
        source: { path: "apps/api/src/well-known.controller.ts", startLine: 3, endLine: 5 },
        framework: "nestjs",
        method: "GET",
        localPath: "/.well-known/config",
        mountPrefix: null,
        fullPathHint: "/.well-known/config",
      },
      {
        source: { path: "apps/web/src/app/(portal)/api/status/route.ts", startLine: 1, endLine: 1 },
        framework: "next-app-router",
        method: "GET",
        localPath: "/api/status",
        mountPrefix: null,
        fullPathHint: "/api/status",
      },
      {
        source: { path: "apps/web/src/app/(portal)/api/status/route.ts", startLine: 2, endLine: 2 },
        framework: "next-app-router",
        method: "POST",
        localPath: "/api/status",
        mountPrefix: null,
        fullPathHint: "/api/status",
      },
    ]));
  });

  it("renders EN/TH command safety callouts and guards non-safe warnings in verifyFinalReport", () => {
    const { root, scope } = sampleRepo();
    writeFileSync(join(scope, "package.json"), JSON.stringify({
      name: "sample",
      scripts: {
        test: "vitest run",
        "db:setup": "bun src/setup-db.ts",
      },
    }, null, 2) + "\n");
    const inventory = collectEvidence(scope);
    const output = join(root, "out", "guide.md");

    const brief = structuredClone(exampleBrief);
    brief.localSetup!.steps = [
      {
        ...brief.localSetup!.steps[0],
        cwd: ".",
        command: "bun run db:setup",
        riskLevel: "caution",
        sideEffects: ["db-mutation"],
        requiresConfirmation: true,
        safetyNote: "Creates local tables and seed data.",
      },
      {
        ...brief.localSetup!.steps[0],
        cwd: ".",
        command: "rm -rf .tmp-cache",
        riskLevel: "destructive",
        sideEffects: ["resets-data"],
        requiresConfirmation: true,
      },
    ];
    brief.localSetup!.verification = {
      text: "Run read-only checkout verification.",
      status: "observed",
      evidence: brief.localSetup!.verification!.evidence,
      cwd: ".",
      command: "npm test",
      riskLevel: "safe",
      sideEffects: ["none"],
    };
    brief.firstTask!.tests[0] = {
      ...brief.firstTask!.tests[0],
      riskLevel: "caution",
      sideEffects: ["writes-files"],
      requiresConfirmation: true,
    };

    const enReport = renderReport(scope, inventory, briefSchema.parse(brief), output, { strict: true });
    expect(enReport).toContain("**Command safety · Caution** · modifies database · confirm before running — Creates local tables and seed data.");
    expect(enReport).toContain("**Command safety · Destructive** · resets or deletes data · explicit confirmation required");
    expect(enReport).toContain("**Command safety · Safe** · read-only");
    expect(enReport).toContain("**Command safety · Caution** · modifies workspace files · confirm before running");
    expect(() => verifyFinalReport(scope, inventory, briefSchema.parse(brief), output, enReport, { strict: true })).not.toThrow();

    const setupWarning = "**Command safety · Caution** · modifies database · confirm before running — Creates local tables and seed data.";
    const testWarning = "**Command safety · Caution** · modifies workspace files · confirm before running";
    const polishedBullet = enReport.replace(setupWarning, `- ${setupWarning}`);
    expect(() => verifyFinalReport(scope, inventory, briefSchema.parse(brief), output, polishedBullet, { strict: true })).not.toThrow();

    expect(() => verifyFinalReport(
      scope, inventory, briefSchema.parse(brief), output, enReport.replace(setupWarning, `<!-- ${setupWarning} -->`), { strict: true },
    )).toThrow("Keep the generated command safety warning before `bun run db:setup`");
    expect(() => verifyFinalReport(
      scope, inventory, briefSchema.parse(brief), output, enReport.replace("**Command safety · Destructive**", "**Command safety · Safe**"), { strict: true },
    )).toThrow("Keep the generated command safety warning before `rm -rf .tmp-cache`");
    expect(() => verifyFinalReport(
      scope, inventory, briefSchema.parse(brief), output, enReport.replace(testWarning, ""), { strict: true },
    )).toThrow('Keep the generated command safety warning before first-task test "checkout"');

    const thBrief = { ...structuredClone(brief), locale: "th" as const };
    const thReport = renderReport(scope, inventory, briefSchema.parse(thBrief), output, { strict: true });
    expect(thReport).toContain("**ความปลอดภัยคำสั่ง · ระวัง** · แก้ไขโครงสร้างหรือข้อมูลฐานข้อมูล · ควรยืนยันก่อนรัน — Creates local tables and seed data.");
    expect(thReport).toContain("**ความปลอดภัยคำสั่ง · อันตราย** · ลบหรือรีเซ็ตข้อมูล · ต้องยืนยันก่อนรันทุกครั้ง");
    expect(thReport).toContain("**ความปลอดภัยคำสั่ง · ปลอดภัย** · อ่านอย่างเดียว");
    expect(() => verifyFinalReport(scope, inventory, briefSchema.parse(thBrief), output, thReport, { strict: true })).not.toThrow();
  });

  it("enforces strict safety metadata on high-risk commands and package scripts without false positives on read-only checks", () => {
    const { root, scope } = sampleRepo();
    writeFileSync(join(scope, "package.json"), JSON.stringify({
      name: "sample",
      scripts: {
        test: "vitest run",
        "custom-init": "drizzle-kit push",
        "db:check-ownership": "node check.js",
        "format:check": "prettier --check .",
      },
    }, null, 2) + "\n");
    const inventory = collectEvidence(scope);
    const output = join(root, "guide.md");

    for (const highRisk of ["bun run custom-init", "nest deploy", "prettier --write .", "prisma migrate reset"]) {
      const unlabeled = structuredClone(exampleBrief);
      unlabeled.localSetup!.steps[0] = {
        ...unlabeled.localSetup!.steps[0],
        cwd: ".",
        command: highRisk,
      };
      expect(() => renderReport(scope, inventory, briefSchema.parse(unlabeled), output)).not.toThrow();
      expect(() => renderReport(scope, inventory, briefSchema.parse(unlabeled), output, { strict: true }))
        .toThrow("Strict mode requires safety metadata");

      const mislabeledSafe = structuredClone(unlabeled);
      mislabeledSafe.localSetup!.steps[0].riskLevel = "safe";
      expect(() => renderReport(scope, inventory, briefSchema.parse(mislabeledSafe), output))
        .toThrow('cannot be labeled riskLevel "safe"');
    }

    const properlyLabeled = structuredClone(exampleBrief);
    properlyLabeled.localSetup!.steps[0] = {
      ...properlyLabeled.localSetup!.steps[0],
      cwd: ".",
      command: "bun run custom-init",
      riskLevel: "caution",
      sideEffects: ["db-mutation"],
    };
    expect(() => renderReport(scope, inventory, briefSchema.parse(properlyLabeled), output, { strict: true })).not.toThrow();

    for (const benign of ['echo "rm -rf /tmp" && npm run format:check', "bun run db:check-ownership"]) {
      const ok = structuredClone(exampleBrief);
      ok.localSetup!.steps[0] = {
        ...ok.localSetup!.steps[0],
        cwd: ".",
        command: benign,
      };
      expect(() => renderReport(scope, inventory, briefSchema.parse(ok), output, { strict: true })).not.toThrow();
    }
  });

  it("canonicalizes symlinked CLI entrypoints in isMainModule", () => {
    const dir = mkdtempSync(join(tmpdir(), "onboarding-cli-"));
    tempPaths.push(dir);
    const targetFile = fileURLToPath(new URL("../scripts/collect-repo.ts", import.meta.url));
    const linkFile = join(dir, "collect-repo-link.ts");
    symlinkSync(targetFile, linkFile);

    const previous = process.argv[1];
    try {
      process.argv[1] = linkFile;
      expect(isMainModule(pathToFileURL(realpathSync(targetFile)).href)).toBe(true);
      expect(isMainModule(pathToFileURL(join(dir, "other.ts")).href)).toBe(false);
    } finally {
      process.argv[1] = previous;
    }
  });

  it("tracks fresh citations, shifts hunks above/below edits cleanly, and flags overlapping edits as stale", () => {
    const { root, scope } = sampleRepo();
    const inventory = collectEvidence(scope);

    // 1. Add a new unrelated test file and edit after checkout()'s cited lines -> citations stay fresh + structural drift reported.
    writeFileSync(join(scope, "src/extra.test.ts"), 'import { expect, test } from "vitest";\ntest("extra", () => expect(1).toBe(1));\n');
    const checkoutPath = join(scope, "src/checkout.ts");
    const originalCheckout = readFileSync(checkoutPath, "utf8");
    writeFileSync(checkoutPath, `${originalCheckout}\n// trailing comment after cited block\n`);

    const afterTrailing = checkFreshness({ directory: scope, evidence: inventory, brief: exampleBrief });
    expect(afterTrailing.overallStatus).toBe("fresh");
    expect(afterTrailing.summary.shiftedCitations).toBe(0);
    expect(afterTrailing.summary.staleCitations).toBe(0);
    expect(afterTrailing.structuralDrift.newTestFiles).toEqual(["src/extra.test.ts"]);
    expect(afterTrailing.structuralDrift.modifiedFiles).toEqual(["src/checkout.ts"]);
    expect(afterTrailing.citations.some((c) => c.original.path === "src/checkout.ts" && c.evidenceOutdated)).toBe(true);

    // 2. Insert 3 header lines strictly above src/checkout.ts#L4-L10 -> clean shifted recovery (+3).
    writeFileSync(checkoutPath, `// header 1\n// header 2\n// header 3\n${originalCheckout}`);
    const afterShift = checkFreshness({ directory: scope, evidence: inventory, brief: exampleBrief });
    expect(afterShift.overallStatus).toBe("shifted");
    expect(afterShift.summary.staleCitations).toBe(0);
    expect(afterShift.summary.shiftedCitations).toBeGreaterThan(0);
    const checkoutOverview = afterShift.citations.find((c) => c.claimPath === "overview" && c.original.path === "src/checkout.ts");
    expect(checkoutOverview).toMatchObject({
      status: "shifted",
      original: { path: "src/checkout.ts", startLine: 4, endLine: 10 },
      resolved: { path: "src/checkout.ts", startLine: 7, endLine: 13 },
    });

    // 3. Modify a line inside src/checkout.ts#L4-L10 -> overlaps cited range, must report stale.
    writeFileSync(checkoutPath, originalCheckout.replace('if (order.payment !== "paid") {', 'if (order.payment !== "captured") {'));
    const afterOverlap = checkFreshness({ directory: scope, evidence: inventory, brief: exampleBrief });
    expect(afterOverlap.overallStatus).toBe("stale");
    expect(afterOverlap.citations.some((c) => c.original.path === "src/checkout.ts" && c.status === "stale")).toBe(true);
    expect(root.length).toBeGreaterThan(0);
  });

  it("tracks in-scope git renames with line shifts, rejects out-of-scope moves, and disables shifting on dirty baselines", () => {
    const { root, scope } = sampleRepo();
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    const inventory = collectEvidence(scope);

    // Move and edit src/checkout.ts inside scope with 2 inserted header lines.
    mkdirSync(join(scope, "src/orders"), { recursive: true });
    git("mv", "examples/sample/src/checkout.ts", "examples/sample/src/orders/checkout-flow.ts");
    const movedPath = join(scope, "src/orders/checkout-flow.ts");
    const movedOriginal = readFileSync(movedPath, "utf8");
    writeFileSync(movedPath, `// banner line 1\n// banner line 2\n${movedOriginal}`);

    // Move src/refunds.ts outside analyzed scope.
    git("mv", "examples/sample/src/refunds.ts", "outside-refunds.ts");

    const renamedReport = checkFreshness({ directory: scope, evidence: inventory, brief: exampleBrief });
    expect(renamedReport.overallStatus).toBe("stale");
    expect(renamedReport.structuralDrift.renamedFiles).toEqual([
      { from: "src/checkout.ts", to: "src/orders/checkout-flow.ts" },
    ]);
    const movedCitation = renamedReport.citations.find((c) => c.claimPath === "overview" && c.original.path === "src/checkout.ts");
    expect(movedCitation).toMatchObject({
      status: "shifted",
      resolved: { path: "src/orders/checkout-flow.ts", startLine: 6, endLine: 12 },
    });
    const outOfScopeCitation = renamedReport.citations.find((c) => c.original.path === "src/refunds.ts");
    expect(outOfScopeCitation?.status).toBe("stale");
    expect(outOfScopeCitation?.reason).toContain("moved outside the analyzed scope");

    // Conservative dirty baseline guard: never compute line shifts when baseline snapshot.dirty === true.
    const { scope: dirtyScope } = sampleRepo();
    writeFileSync(join(dirtyScope, "untracked.txt"), "dirty baseline\n");
    const dirtyInventory = collectEvidence(dirtyScope);
    expect(dirtyInventory.snapshot.dirty).toBe(true);
    const dirtyCheckout = join(dirtyScope, "src/checkout.ts");
    writeFileSync(dirtyCheckout, `// added header\n${readFileSync(dirtyCheckout, "utf8")}`);
    const dirtyFreshness = checkFreshness({ directory: dirtyScope, evidence: dirtyInventory, brief: exampleBrief });
    expect(dirtyFreshness.overallStatus).toBe("stale");
    expect(dirtyFreshness.summary.shiftedCitations).toBe(0);
    expect(dirtyFreshness.citations.find((c) => c.original.path === "src/checkout.ts")?.reason)
      .toContain("dirty baseline snapshot");
  });

  it("detects stale setup/test commands when scripts disappear, gain unannotated safety risk, or lose expectedTests", () => {
    const { scope } = sampleRepo();
    writeFileSync(join(scope, "package.json"), JSON.stringify({
      name: "sample",
      scripts: { test: "vitest run", "prep:env": "echo ok" },
    }, null, 2) + "\n");
    execFileSync("git", ["-C", join(scope, "../.."), "add", "."], { stdio: "pipe" });
    execFileSync("git", ["-C", join(scope, "../.."), "-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "manifest"], { stdio: "pipe" });
    const inventory = collectEvidence(scope);

    const brief = structuredClone(exampleBrief);
    brief.localSetup!.steps[0] = {
      ...brief.localSetup!.steps[0],
      cwd: ".",
      command: "npm run prep:env",
      riskLevel: "safe",
      sideEffects: ["none"],
    };

    expect(checkFreshness({ directory: scope, evidence: inventory, brief: briefSchema.parse(brief) }).overallStatus).toBe("fresh");

    // Mutate prep:env to run drizzle-kit push without updating riskLevel: "safe" -> command becomes stale.
    writeFileSync(join(scope, "package.json"), JSON.stringify({
      name: "sample",
      scripts: { "prep:env": "drizzle-kit push" },
    }, null, 2) + "\n");
    rmSync(join(scope, "src/checkout.test.ts"));

    const drifted = checkFreshness({ directory: scope, evidence: inventory, brief: briefSchema.parse(brief) });
    expect(drifted.overallStatus).toBe("stale");
    expect(drifted.commands.find((c) => c.claimPath === "localSetup.steps[0]")?.status).toBe("stale");
    expect(drifted.commands.find((c) => c.claimPath === "firstTask.tests[0]")?.reasons.join(" "))
      .toContain("Expected test file is missing");
  });

  it("audits ONBOARDING.md directly in markdown mode and detects shifted, out-of-bounds, and headerless links", () => {
    const { root, scope } = sampleRepo();
    const inventory = collectEvidence(scope);
    const mdPath = join(root, "out", "ONBOARDING.th.md");
    const thBrief = { ...structuredClone(exampleBrief), locale: "th" as const };
    mkdirSync(dirname(mdPath), { recursive: true });
    writeFileSync(mdPath, renderReport(scope, inventory, thBrief, mdPath, { strict: true }));

    const initial = checkMarkdownFreshness({ directory: scope, markdownPath: mdPath });
    expect(initial.mode).toBe("markdown");
    expect(initial.overallStatus).toBe("fresh");
    expect(initial.markdownHeaderStale).toBe(false);
    expect(initial.summary.freshCitations).toBeGreaterThan(0);

    // Shift checkout.ts lines above cited range -> markdown mode reports shifted.
    const checkoutPath = join(scope, "src/checkout.ts");
    const originalCheckout = readFileSync(checkoutPath, "utf8");
    writeFileSync(checkoutPath, `// banner 1\n// banner 2\n${originalCheckout}`);

    const shiftedMd = checkMarkdownFreshness({ directory: scope, markdownPath: mdPath });
    expect(shiftedMd.overallStatus).toBe("shifted");
    expect(shiftedMd.markdownHeaderStale).toBe(true);
    expect(shiftedMd.markdownLinks?.some((l) => l.path === "src/checkout.ts" && l.status === "shifted" &&
      l.resolved?.startLine === 6 && l.resolved?.endLine === 12)).toBe(true);

    // Verify compiled CLI behavior on --markdown and --fail-on-stale when dist/ exists, plus corrupted header handling.
    writeFileSync(mdPath, "# Plain markdown without snapshot header\n\n[checkout](../examples/sample/src/checkout.ts#L1-L999)\n");
    const missingHeader = checkMarkdownFreshness({ directory: scope, markdownPath: mdPath });
    expect(missingHeader.overallStatus).toBe("stale");
    expect(missingHeader.markdownHeaderStale).toBe(true);
    expect(missingHeader.markdownLinks?.[0].status).toBe("stale");
  });

  it("produces bit-identical output from incremental collection across clean, leaf-edit, add, hub-edit, tsconfig-edit, and delete scenarios", () => {
    const { scope } = sampleRepo();
    const write = (rel: string, content: string) => {
      const target = join(scope, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    };

    write("tsconfig.json", JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { "@/*": ["./src/*"] } },
    }));
    write("src/lib/api.ts", 'import axios from "axios";\nexport const api = axios.create({ baseURL: "/api" });\n');
    write("src/client.ts", 'import { api } from "@/lib/api";\nexport function load() { return api.get("/items"); }\n');
    write("src/routes.ts", 'import { Elysia } from "elysia";\nexport const app = new Elysia({ prefix: "/api" }).get("/items", () => []);\n');
    write("src/helper.cjs", "function help() { return 1; }\nmodule.exports = { help };\n");
    write("src/cjs-user.js", 'const { help } = require("./helper.cjs");\nexport function useHelp() { return help(); }\n');
    write("src/unresolved.ts", 'import "./future";\nexport const ready = true;\n');

    const base = collectEvidence(scope);

    // 1. Clean unchanged tree -> 0 active source AST parses
    expect(collectEvidence(scope, { baseEvidence: base })).toEqual(collectEvidence(scope));

    // 2. Edit leaf client + add JS helper call while preserving axios.create baseURL hint from unchanged hub
    write("src/client.ts", [
      'import { api } from "@/lib/api";',
      "export function load() { return api.get('/items'); }",
      "export function save() { return api.post('/items', {}); }",
    ].join("\n"));
    const afterLeaf = collectEvidence(scope, { baseEvidence: base });
    expect(afterLeaf).toEqual(collectEvidence(scope));
    expect(afterLeaf.httpBoundaries?.clientRequests).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: "POST", rawPath: "/items", baseUrlHint: "/api", resolvedPathHint: "/api/items" }),
    ]));

    // 3. Add src/future.ts (resolving src/unresolved.ts's previously null import) + add new test file
    write("src/future.ts", "export function future() { return 42; }\n");
    write("src/future.test.ts", 'import { future } from "./future";\n');
    expect(collectEvidence(scope, { baseEvidence: base })).toEqual(collectEvidence(scope));

    // 4. Edit hub file src/lib/api.ts (changes baseURL from /api to /v2 -> triggers full boundary recomputation)
    write("src/lib/api.ts", 'import axios from "axios";\nexport const api = axios.create({ baseURL: "/v2" });\n');
    const afterHub = collectEvidence(scope, { baseEvidence: base });
    expect(afterHub).toEqual(collectEvidence(scope));
    expect(afterHub.httpBoundaries?.clientRequests[0].resolvedPathHint).toBe("/v2/items");

    // 5. Modify tsconfig.json aliases + delete src/helper.cjs imported via require()
    write("tsconfig.json", JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { "@/*": ["./src/*"], "@lib/*": ["./src/lib/*"] } },
    }));
    rmSync(join(scope, "src/helper.cjs"));
    expect(collectEvidence(scope, { baseEvidence: base })).toEqual(collectEvidence(scope));
  });

  it("reports structural evidence diffs (routes, proxies, package scripts, declarations) during freshness checks", () => {
    const { scope } = sampleRepo();
    const write = (rel: string, content: string) => {
      const target = join(scope, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    };

    write("package.json", JSON.stringify({
      name: "sample-api",
      scripts: { test: "vitest run", "check:read": "tsc --noEmit" },
      dependencies: { elysia: "1.4.30" },
    }, null, 2) + "\n");
    write("proxy.conf.json", '{\n  "/api": { "target": "http://localhost:3001" }\n}\n');
    write("src/routes.ts", 'import { Elysia } from "elysia";\nexport const app = new Elysia({ prefix: "/api" }).get("/items", () => []);\n');
    execFileSync("git", ["-C", join(scope, "../.."), "add", "."], { stdio: "pipe" });
    execFileSync("git", ["-C", join(scope, "../.."), "-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "initial"], { stdio: "pipe" });

    const oldEvidence = collectEvidence(scope);

    // Evolve repo: change proxy target, replace GET /items with POST /items + saveItem declaration, and mutate package scripts.
    write("proxy.conf.json", '{\n  "/api": { "target": "http://localhost:4001" }\n}\n');
    write("src/routes.ts", [
      'import { Elysia } from "elysia";',
      "export function saveItem() { return true; }",
      'export const app = new Elysia({ prefix: "/api" }).post("/items", () => saveItem());',
    ].join("\n"));
    write("package.json", JSON.stringify({
      name: "sample-api",
      scripts: { test: "vitest run", "db:migrate": "drizzle-kit migrate" },
      dependencies: { elysia: "1.4.30", "drizzle-orm": "0.45.3" },
    }, null, 2) + "\n");

    const newEvidence = collectEvidence(scope, { baseEvidence: oldEvidence });
    const diff = diffEvidence(oldEvidence, newEvidence);
    expect(diff.comparablePackages).toBe(true);
    expect(diff.comparableBoundaries).toBe(true);
    expect(diff.changedPackages).toEqual([
      {
        path: "package.json",
        addedScripts: ["db:migrate"],
        removedScripts: ["check:read"],
        changedScripts: [],
        addedFrameworks: ["drizzle"],
        removedFrameworks: [],
        managersChanged: false,
      },
    ]);
    expect(diff.addedProxies[0].destination).toBe("http://localhost:4001");
    expect(diff.removedProxies[0].destination).toBe("http://localhost:3001");
    expect(diff.addedRoutes).toEqual([expect.objectContaining({ method: "POST", path: "/api/items" })]);
    expect(diff.removedRoutes).toEqual([expect.objectContaining({ method: "GET", path: "/api/items" })]);
    expect(diff.addedDeclarations).toEqual([expect.objectContaining({ path: "src/routes.ts", name: "saveItem", kind: "function" })]);

    const freshness = checkFreshness({ directory: scope, evidence: oldEvidence, brief: exampleBrief, newEvidence });
    expect(freshness.evidenceDiff).toEqual(diff);
    expect(freshness.notices.some((n) => n.includes("HTTP routes changed (+1/-1)"))).toBe(true);
    expect(freshness.notices.some((n) => n.includes("Proxy/rewrite rules changed (+1/-1)"))).toBe(true);
    expect(freshness.notices.some((n) => n.includes("Package scripts changed in package.json"))).toBe(true);
  });

  it("applies byte-verified citation shifts and 0-hunk test renames while preserving strict report integrity", () => {
    const { root, scope } = sampleRepo();
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    const oldEvidence = collectEvidence(scope);
    const mdPath = join(root, "out", "ONBOARDING.md");
    mkdirSync(dirname(mdPath), { recursive: true });
    writeFileSync(mdPath, renderReport(scope, oldEvidence, exampleBrief, mdPath, { strict: true }));

    // Insert banner lines above checkout() and perform a 0-hunk identical git rename on its test file.
    const checkoutPath = join(scope, "src/checkout.ts");
    writeFileSync(checkoutPath, `// banner line 1\n// banner line 2\n${readFileSync(checkoutPath, "utf8")}`);
    git("mv", "examples/sample/src/checkout.test.ts", "examples/sample/src/checkout.spec.ts");
    git("add", "examples/sample");
    git("-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "shift and rename");

    // With applyShifts: false, citations and expectedTests remain untouched and auto-render stays blocked.
    const previewOnly = refreshBrief({
      directory: scope,
      oldEvidence,
      oldBrief: exampleBrief,
      applyShifts: false,
      strict: true,
    });
    expect(previewOnly.appliedShifts).toEqual([]);
    expect(previewOnly.updatedExpectedTests).toEqual([]);
    expect(previewOnly.updatedBrief).toEqual(exampleBrief);
    expect(previewOnly.freshnessBefore.summary.shiftedCitations).toBeGreaterThan(0);
    expect(previewOnly.freshnessAfter.summary.shiftedCitations).toBeGreaterThan(0);
    expect(previewOnly.canAutoRender).toBe(false);

    // With default applyShifts: true, shifted citations & 0-hunk test renames update and render cleanly.
    const refreshed = refreshBrief({
      directory: scope,
      oldEvidence,
      oldBrief: exampleBrief,
      outputPath: mdPath,
      strict: true,
    });
    expect(refreshed.freshnessBefore.overallStatus).toBe("stale");
    expect(refreshed.freshnessBefore.summary.shiftedCitations).toBeGreaterThan(0);
    expect(refreshed.freshnessBefore.commands.find((c) => c.claimPath === "firstTask.tests[0]")?.status).toBe("stale");
    expect(refreshed.appliedShifts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        claimPath: "overview",
        from: { path: "src/checkout.ts", startLine: 4, endLine: 10 },
        to: { path: "src/checkout.ts", startLine: 6, endLine: 12 },
      }),
      expect.objectContaining({
        claimPath: "firstTask.tests[0]",
        from: { path: "src/checkout.test.ts", startLine: 7, endLine: 23 },
        to: { path: "src/checkout.spec.ts", startLine: 7, endLine: 23 },
      }),
    ]));
    expect(refreshed.updatedExpectedTests).toEqual([
      { claimPath: "firstTask.tests[0]", from: "src/checkout.test.ts", to: "src/checkout.spec.ts" },
      { claimPath: "firstTask.tests[0]", from: "src/checkout.test.ts", to: "src/checkout.spec.ts" },
    ]);
    expect(refreshed.freshnessAfter.overallStatus).toBe("fresh");
    expect(refreshed.manualEditsDetected).toBe(false);
    expect(refreshed.canAutoRender).toBe(true);
    expect(refreshed.renderedMarkdown).toBeDefined();
    expect(refreshed.renderedMarkdown).toContain(refreshed.newEvidence.snapshot.commit);
    expect(refreshed.renderedMarkdown).toContain("src/checkout.spec.ts");
    expect(() =>
      verifyFinalReport(scope, refreshed.newEvidence, refreshed.updatedBrief, mdPath, refreshed.renderedMarkdown!, {
        strict: true,
      })).not.toThrow();
  });

  it("keeps stale claims and structural deltas in pendingReview and protects manually edited Markdown unless forced", () => {
    // Part A: mixed safe shift + overlapping edit + modified renamed test + stale script + new test file
    const { root, scope } = sampleRepo();
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    writeFileSync(join(scope, "package.json"), JSON.stringify({
      name: "sample",
      scripts: { test: "vitest run", "prep:env": "echo ok" },
    }, null, 2) + "\n");
    git("add", ".");
    git("-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "manifest");

    const oldEvidence = collectEvidence(scope);
    const brief = structuredClone(exampleBrief);
    brief.localSetup!.steps[0] = {
      ...brief.localSetup!.steps[0],
      cwd: ".",
      command: "npm run prep:env",
      riskLevel: "safe",
      sideEffects: ["none"],
    };
    const parsedBrief = briefSchema.parse(brief);
    const mdPath = join(root, "out", "ONBOARDING.md");
    mkdirSync(dirname(mdPath), { recursive: true });
    writeFileSync(mdPath, renderReport(scope, oldEvidence, parsedBrief, mdPath, { strict: true }));

    // 1. Safe shift in src/refunds.ts
    const refundsPath = join(scope, "src/refunds.ts");
    writeFileSync(refundsPath, `// note 1\n// note 2\n${readFileSync(refundsPath, "utf8")}`);
    // 2. Overlapping edit in src/checkout.ts (stale)
    const checkoutPath = join(scope, "src/checkout.ts");
    writeFileSync(checkoutPath, readFileSync(checkoutPath, "utf8").replace("payment_required", "payment_needed"));
    // 3. Rename + modify src/checkout.test.ts (must NOT auto-update expectedTests)
    git("mv", "examples/sample/src/checkout.test.ts", "examples/sample/src/checkout.moved.test.ts");
    const movedTestPath = join(scope, "src/checkout.moved.test.ts");
    writeFileSync(movedTestPath, readFileSync(movedTestPath, "utf8").replace("payment_required", "payment_needed"));
    // 4. Stale script safety & added test file
    writeFileSync(join(scope, "package.json"), JSON.stringify({
      name: "sample",
      scripts: { test: "vitest run", "prep:env": "drizzle-kit push", "check:new": "tsc --noEmit" },
    }, null, 2) + "\n");
    writeFileSync(join(scope, "src/extra.test.ts"), "import { checkout } from './checkout';\nvoid checkout;\n");

    const mixed = refreshBrief({
      directory: scope,
      oldEvidence,
      oldBrief: parsedBrief,
      outputPath: mdPath,
      strict: true,
    });
    expect(mixed.appliedShifts).toContainEqual(expect.objectContaining({
      from: { path: "src/refunds.ts", startLine: 3, endLine: 6 },
      to: { path: "src/refunds.ts", startLine: 5, endLine: 8 },
    }));
    expect(mixed.updatedExpectedTests).toEqual([]);
    expect(mixed.canAutoRender).toBe(false);
    expect(mixed.renderedMarkdown).toBeUndefined();
    expect(mixed.freshnessAfter.overallStatus).toBe("stale");
    expect(mixed.pendingReview.some((p) => p.kind === "citation" && p.citation?.path === "src/checkout.ts")).toBe(true);
    expect(mixed.pendingReview.some((p) => p.kind === "command" && p.claimPath === "localSetup.steps[0]")).toBe(true);
    expect(mixed.pendingReview.some((p) => p.kind === "structural" && p.claimPath === "structuralDrift.newTestFiles")).toBe(true);
    expect(mixed.pendingReview.some((p) => p.kind === "structural" && p.claimPath === "packages[package.json]")).toBe(true);
  });

  it("merges manual Markdown prose and custom sections per-section while blocking conflicting guard updates unless forced", () => {
    const cleanRepo = sampleRepo();
    const cleanGit = (...args: string[]) => execFileSync("git", ["-C", cleanRepo.root, ...args], { stdio: "pipe" });
    const cleanEvidence = collectEvidence(cleanRepo.scope);
    const editedMdPath = join(cleanRepo.root, "out", "ONBOARDING.md");
    mkdirSync(dirname(editedMdPath), { recursive: true });
    const initialMd = renderReport(cleanRepo.scope, cleanEvidence, exampleBrief, editedMdPath, { strict: true });

    // Edit title, prose inside "Project in a minute", and add a custom section; keep "Your first task" untouched.
    const polishedMd = `${initialMd
      .replace("# Order platform onboarding", "# Team custom onboarding")
      .replace("Customers submit orders through checkout.", "Customers manually submit orders through checkout.")}\n## Team Notes\nExtra team checklist preserved across refreshes.\n`;
    writeFileSync(editedMdPath, polishedMd);

    // Commit a header shift in src/checkout.ts and a 0-hunk rename in src/checkout.test.ts.
    const cleanCheckout = join(cleanRepo.scope, "src/checkout.ts");
    writeFileSync(cleanCheckout, `// banner 1\n${readFileSync(cleanCheckout, "utf8")}`);
    cleanGit("mv", "examples/sample/src/checkout.test.ts", "examples/sample/src/checkout.spec.ts");
    cleanGit("add", ".");
    cleanGit("-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "shift and rename");

    const merged = refreshBrief({
      directory: cleanRepo.scope,
      oldEvidence: cleanEvidence,
      oldBrief: exampleBrief,
      outputPath: editedMdPath,
      strict: true,
    });
    expect(merged.canAutoRender).toBe(true);
    expect(merged.manualEditsDetected).toBe(true);
    expect(merged.sectionMerged).toBe(true);
    expect(merged.mergeConflicts).toEqual([]);
    expect(merged.renderedMarkdown).toBeDefined();
    expect(merged.renderedMarkdown).toContain("# Team custom onboarding");
    expect(merged.renderedMarkdown).toContain("Customers manually submit orders through checkout.");
    expect(merged.renderedMarkdown).toContain("## Team Notes\n\nExtra team checklist preserved across refreshes.");
    expect(merged.renderedMarkdown).toContain("checkout.ts#L5-L11");
    expect(merged.renderedMarkdown).toContain("src/checkout.spec.ts");
    expect(merged.renderedMarkdown).toContain(merged.newEvidence.snapshot.commit!);
    expect(() =>
      verifyFinalReport(cleanRepo.scope, merged.newEvidence, merged.updatedBrief, editedMdPath, merged.renderedMarkdown!, {
        strict: true,
      })).not.toThrow();

    // Now manually edit a line inside "Your first task" where the generated test guard also changed -> must conflict and block overwrite.
    const conflictMd = polishedMd.replace(
      "Check where an unpaid order is rejected",
      "Custom first-task wording conflict",
    );
    expect(conflictMd).not.toBe(polishedMd);
    writeFileSync(editedMdPath, conflictMd);
    const conflicted = refreshBrief({
      directory: cleanRepo.scope,
      oldEvidence: cleanEvidence,
      oldBrief: exampleBrief,
      outputPath: editedMdPath,
      strict: true,
    });
    expect(conflicted.canAutoRender).toBe(true);
    expect(conflicted.manualEditsDetected).toBe(true);
    expect(conflicted.sectionMerged).toBe(false);
    expect(conflicted.mergeConflicts.some((msg) => msg.includes("## Your first task"))).toBe(true);
    expect(conflicted.renderedMarkdown).toBeUndefined();

    const forced = refreshBrief({
      directory: cleanRepo.scope,
      oldEvidence: cleanEvidence,
      oldBrief: exampleBrief,
      outputPath: editedMdPath,
      strict: true,
      force: true,
    });
    expect(forced.manualEditsDetected).toBe(true);
    expect(forced.sectionMerged).toBe(false);
    expect(forced.mergeConflicts).toEqual([]);
    expect(forced.canAutoRender).toBe(true);
    expect(forced.renderedMarkdown).toBeDefined();
    expect(() =>
      verifyFinalReport(cleanRepo.scope, forced.newEvidence, forced.updatedBrief, editedMdPath, forced.renderedMarkdown!, {
        strict: true,
      })).not.toThrow();
  }, 15_000);

  it("renders and enforces node-test guards across pre-positional args, NODE_OPTIONS scripts, wrong files, and skips", () => {
    const { scope } = sampleRepo();
    mkdirSync(join(scope, "src"), { recursive: true });
    writeFileSync(join(scope, "package.json"), JSON.stringify({
      name: "node-runner-sample",
      scripts: {
        bare: "node --test",
        scoped: "node --test src/orders.test.mjs",
      },
    }, null, 2) + "\n");
    writeFileSync(join(scope, "src/orders.test.mjs"), [
      'import { describe, it } from "node:test";',
      'import assert from "node:assert/strict";',
      'describe("Orders", () => {',
      '  describe("Create", () => {',
      '    it("accepts paid order", () => assert.equal(1, 1));',
      '    it.skip("skipped future case", () => assert.equal(1, 2));',
      "  });",
      "});",
    ].join("\n") + "\n");
    writeFileSync(join(scope, "src/other.test.mjs"), [
      'import { describe, it } from "node:test";',
      'import assert from "node:assert/strict";',
      'describe("Orders", () => {',
      '  describe("Create", () => {',
      '    it("accepts paid order", () => assert.equal(1, 1));',
      "  });",
      "});",
    ].join("\n") + "\n");
    execFileSync("git", ["-C", join(scope, "../.."), "add", "."], { stdio: "pipe" });
    execFileSync("git", ["-C", join(scope, "../.."), "-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "node test fixture"], { stdio: "pipe" });

    const inventory = collectEvidence(scope);
    const mdPath = join(scope, "../..", "out", "NODE_ONBOARDING.md");
    mkdirSync(dirname(mdPath), { recursive: true });

    const makeBrief = (cmd: NonNullable<ReturnType<typeof briefSchema.parse>["firstTask"]>["tests"][number]["command"]) => {
      const b = structuredClone(exampleBrief);
      b.localSetup!.steps[0] = {
        ...b.localSetup!.steps[0],
        cwd: ".",
        command: "npm run bare -- --version",
        riskLevel: "safe",
        sideEffects: ["none"],
      };
      b.firstTask!.criteria[0] = {
        text: "Paid orders pass node:test verification.",
        status: "observed",
        evidence: [{ path: "src/orders.test.mjs", startLine: 5, endLine: 5 }],
        verification: { kind: "tests", ids: ["node_orders"] },
      };
      b.firstTask!.tests = [{
        id: "node_orders",
        text: "Run node:test cases for order creation.",
        status: "observed",
        evidence: [{ path: "src/orders.test.mjs", startLine: 3, endLine: 7 }],
        cwd: ".",
        command: cmd,
        riskLevel: "safe",
        sideEffects: ["none"],
        resultCheck: {
          kind: "node-test",
          minimumPassed: 1,
          expectedTests: [{ path: "src/orders.test.mjs", fullName: "Orders Create accepts paid order" }],
        },
      }];
      return briefSchema.parse(b);
    };

    // 1. Bare npm-script puts --test-reporter before args without needing NODE_OPTIONS.
    const prePosReport = renderReport(scope, inventory, makeBrief({
      kind: "npm-script",
      name: "bare",
      args: ["src/orders.test.mjs"],
    }), mdPath, { strict: true });
    const prePosGuard = prePosReport.match(/^~~~sh\n(\([\s\S]*?^CHECK_TEST_RESULTS\n\))\n~~~$/m)?.[1];
    expect(prePosGuard).toBeDefined();
    expect(prePosGuard).not.toContain("NODE_OPTIONS");
    expect(() =>
      verifyFinalReport(scope, inventory, makeBrief({
        kind: "npm-script",
        name: "bare",
        args: ["src/orders.test.mjs"],
      }), mdPath, prePosReport, { strict: true })).not.toThrow();

    const passRun = spawnSync("sh", ["-c", prePosGuard!], { cwd: scope, encoding: "utf8" });
    expect(passRun.status).toBe(0);
    expect(passRun.stdout).toContain("Verified 1 passing tests.");

    // Tamper guard to run other.test.mjs -> must exit 1 because expected file didn't pass.
    const wrongFileGuard = prePosGuard!.replace("src/orders.test.mjs", "src/other.test.mjs");
    const wrongFileRun = spawnSync("sh", ["-c", wrongFileGuard], { cwd: scope, encoding: "utf8" });
    expect(wrongFileRun.status).toBe(1);
    expect(wrongFileRun.stderr).toContain("Expected test did not pass in src/orders.test.mjs");

    // 2. Hardcoded positional script uses NODE_OPTIONS injection cleanly and rejects all-skipped filter.
    const scopedReport = renderReport(scope, inventory, makeBrief("npm run scoped"), mdPath, { strict: true });
    const scopedGuard = scopedReport.match(/^~~~sh\n(\([\s\S]*?^CHECK_TEST_RESULTS\n\))\n~~~$/m)?.[1];
    expect(scopedGuard).toContain("NODE_OPTIONS=");
    expect(scopedGuard).not.toContain("--test-reporter-destination=/dev/null");
    const scopedPass = spawnSync("sh", ["-c", scopedGuard!], { cwd: scope, encoding: "utf8" });
    expect(scopedPass.status).toBe(0);
    expect(scopedPass.stdout).toContain("Verified 1 passing tests.");

    const skippedGuard = prePosGuard!.replace("src/orders.test.mjs", "--test-name-pattern='skipped future case' src/orders.test.mjs");
    const skippedRun = spawnSync("sh", ["-c", skippedGuard], { cwd: scope, encoding: "utf8" });
    expect(skippedRun.status).toBe(1);
  });

  it("renders and validates bun-junit XML guards including nested describe hierarchy, XML entities, and skip rejection", () => {
    const { scope } = sampleRepo();
    mkdirSync(join(scope, "src"), { recursive: true });
    writeFileSync(join(scope, "package.json"), JSON.stringify({
      name: "bun-runner-sample",
      scripts: { test: "bun test" },
    }, null, 2) + "\n");
    writeFileSync(join(scope, "src/orders.test.ts"), [
      'import { describe, expect, test } from "bun:test";',
      'describe("Outer > Scope", () => {',
      '  describe("Inner", () => {',
      '    test("saves & verifies", () => expect(1).toBe(1));',
      '    test.skip("skipped case", () => expect(1).toBe(1));',
      "  });",
      "});",
    ].join("\n") + "\n");
    execFileSync("git", ["-C", join(scope, "../.."), "add", "."], { stdio: "pipe" });
    execFileSync("git", ["-C", join(scope, "../.."), "-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "bun fixture"], { stdio: "pipe" });

    const inventory = collectEvidence(scope);
    const mdPath = join(scope, "../..", "out", "BUN_ONBOARDING.md");
    mkdirSync(dirname(mdPath), { recursive: true });

    const brief = structuredClone(exampleBrief);
    brief.localSetup!.steps[0] = {
      ...brief.localSetup!.steps[0],
      cwd: ".",
      command: "npm run test -- --version",
      riskLevel: "safe",
      sideEffects: ["none"],
    };
    brief.firstTask!.criteria[0] = {
      text: "Nested Bun test verifies save path.",
      status: "observed",
      evidence: [{ path: "src/orders.test.ts", startLine: 4, endLine: 4 }],
      verification: { kind: "tests", ids: ["bun_orders"] },
    };
    brief.firstTask!.tests = [{
      id: "bun_orders",
      text: "Run Bun test suite for orders.",
      status: "observed",
      evidence: [{ path: "src/orders.test.ts", startLine: 2, endLine: 6 }],
      cwd: ".",
      command: "bun test src/orders.test.ts",
      riskLevel: "safe",
      sideEffects: ["none"],
      resultCheck: {
        kind: "bun-junit",
        minimumPassed: 1,
        expectedTests: [{ path: "src/orders.test.ts", fullName: "Outer > Scope Inner saves & verifies" }],
      },
    }];
    const parsedBrief = briefSchema.parse(brief);
    const report = renderReport(scope, inventory, parsedBrief, mdPath, { strict: true });
    expect(() => verifyFinalReport(scope, inventory, parsedBrief, mdPath, report, { strict: true })).not.toThrow();

    // Missing expectedTests in strict mode must fail.
    const noExpected = structuredClone(parsedBrief);
    delete (noExpected.firstTask!.tests[0].resultCheck as { expectedTests?: unknown }).expectedTests;
    expect(() => renderReport(scope, inventory, noExpected, mdPath, { strict: true }))
      .toThrow(/Strict mode requires expectedTests for first-task test "bun_orders" \(bun-junit\)/);

    // Extract inline Node checker script and validate against real Bun JUnit XML structure.
    const nodeMatch = report.match(/^  node --input-type=commonjs - "\$test_report" ([^\n]+) <<'CHECK_TEST_RESULTS'\n([\s\S]*?)\nCHECK_TEST_RESULTS$/m);
    expect(nodeMatch).toBeDefined();
    const argParts = nodeMatch![1].match(/^\S+\s+([\s\S]+)$/);
    const expectedJson = JSON.stringify([{ path: "src/orders.test.ts", fullName: "Outer > Scope Inner saves & verifies" }]);
    expect(argParts?.[1]).toBe(`'${expectedJson}'`);

    const checkerScript = nodeMatch![2];
    const xmlPath = join(scope, "bun.xml");
    const runXmlCheck = (xml: string) => {
      writeFileSync(xmlPath, xml);
      return spawnSync(process.execPath, ["--input-type=commonjs", "-", xmlPath, "1", expectedJson], {
        cwd: scope,
        input: checkerScript,
        encoding: "utf8",
      });
    };

    // Valid Bun nested XML (note Bun's reversed classname attr must not override top-down <testsuite> stack!)
    const validRun = runXmlCheck([
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="bun test" tests="2" assertions="1" failures="0" skipped="1">',
      '  <testsuite name="src/orders.test.ts" file="src/orders.test.ts" tests="2" failures="0" skipped="1">',
      '    <testsuite name="Outer &gt; Scope" file="src/orders.test.ts" line="2" tests="2" failures="0" skipped="1">',
      '      <testsuite name="Inner" file="src/orders.test.ts" line="3" tests="2" failures="0" skipped="1">',
      '        <testcase name="saves &amp; verifies" classname="Inner &gt; Outer &gt; Scope" file="src/orders.test.ts" line="4" />',
      '        <testcase name="skipped case" classname="Inner &gt; Outer &gt; Scope" file="src/orders.test.ts" line="5"><skipped /></testcase>',
      "      </testsuite>",
      "    </testsuite>",
      "  </testsuite>",
      "</testsuites>",
    ].join("\n"));
    expect(validRun.status).toBe(0);
    expect(validRun.stdout).toContain("Verified 1 passing tests.");

    // Skipped expected case fails even if another case passed.
    const skippedExpectedRun = runXmlCheck([
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="bun test" tests="2" failures="0" skipped="1">',
      '  <testsuite name="src/orders.test.ts" file="src/orders.test.ts" tests="2" failures="0" skipped="1">',
      '    <testsuite name="Outer &gt; Scope" file="src/orders.test.ts" line="2">',
      '      <testsuite name="Inner" file="src/orders.test.ts" line="3">',
      '        <testcase name="saves &amp; verifies" file="src/orders.test.ts" line="4"><skipped /></testcase>',
      '        <testcase name="other case" file="src/orders.test.ts" line="5" />',
      "      </testsuite>",
      "    </testsuite>",
      "  </testsuite>",
      "</testsuites>",
    ].join("\n"));
    expect(skippedExpectedRun.status).toBe(1);

    // Real bun execution when bun binary is available in environment.
    if (spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0) {
      const bunGuard = report.match(/^~~~sh\n(\([\s\S]*?^CHECK_TEST_RESULTS\n\))\n~~~$/m)?.[1];
      const liveBun = spawnSync("sh", ["-c", bunGuard!], { cwd: scope, encoding: "utf8" });
      expect(liveBun.status).toBe(0);
      expect(liveBun.stdout).toContain("Verified 1 passing tests.");
    }
  });

  it("detects package script body modifications in diffEvidence while staying compatible with legacy evidence", () => {
    const { scope } = sampleRepo();
    writeFileSync(join(scope, "package.json"), JSON.stringify({
      name: "script-body-sample",
      scripts: { test: "vitest run", "lint:check": "eslint src" },
    }, null, 2) + "\n");
    execFileSync("git", ["-C", join(scope, "../.."), "add", "."], { stdio: "pipe" });
    execFileSync("git", ["-C", join(scope, "../.."), "-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "scripts init"], { stdio: "pipe" });

    const oldEvidence = collectEvidence(scope);
    expect(oldEvidence.packages?.[0].scripts).toEqual({
      "lint:check": "eslint src",
      test: "vitest run",
    });

    // Modify lint:check script body cleanly without adding/removing script names.
    writeFileSync(join(scope, "package.json"), JSON.stringify({
      name: "script-body-sample",
      scripts: { test: "vitest run", "lint:check": "prettier --write ." },
    }, null, 2) + "\n");

    const newEvidence = collectEvidence(scope, { baseEvidence: oldEvidence });
    expect(newEvidence).toEqual(collectEvidence(scope));

    const diff = diffEvidence(oldEvidence, newEvidence);
    expect(diff.changedPackages).toEqual([
      {
        path: "package.json",
        addedScripts: [],
        removedScripts: [],
        changedScripts: [{ name: "lint:check", before: "eslint src", after: "prettier --write ." }],
        addedFrameworks: [],
        removedFrameworks: [],
        managersChanged: false,
      },
    ]);

    const freshness = checkFreshness({ directory: scope, evidence: oldEvidence, brief: exampleBrief, newEvidence });
    expect(freshness.notices.some((n) => n.includes("Package scripts modified in package.json: lint:check"))).toBe(true);

    const refreshed = refreshBrief({ directory: scope, oldEvidence, oldBrief: exampleBrief, newEvidence });
    expect(refreshed.pendingReview.some((p) =>
      p.kind === "structural" &&
      p.claimPath === "packages[package.json].scripts" &&
      p.message.includes("prettier --write ."))).toBe(true);

    // Backward compatibility: legacy v0.4.0 evidence without packages[].scripts does not emit false changedScripts.
    const legacyOld = structuredClone(oldEvidence);
    for (const pkg of legacyOld.packages ?? []) delete pkg.scripts;
    const legacyDiff = diffEvidence(legacyOld, newEvidence);
    expect(legacyDiff.changedPackages).toEqual([]);
  });

  it("discovers Python manifests, lockfiles, exclusions, test conventions, and --no-py", () => {
    const root = mkdtempSync(join(tmpdir(), "py-discovery-"));
    tempPaths.push(root);
    const write = (rel: string, content: string) => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };

    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    write(".venv/lib/site.py", "def ignored(): pass\n");
    write("venv/lib/site.py", "def ignored(): pass\n");
    write("__pycache__/app.pyc", "binary\n");
    write(".pytest_cache/README.md", "cache\n");
    write(".mypy_cache/state.json", "{}\n");
    write(".ruff_cache/0.5.0/state", "{}\n");
    write(".tox/py312/keep.py", "pass\n");
    write("vendor/third_party.py", "pass\n");

    write("pyproject.toml", [
      "[tool.uv.workspace]",
      'members = ["services/*"]',
      "",
      "[dependency-groups]",
      'dev = ["pytest>=8.3"]',
    ].join("\n"));
    write("uv.lock", "version = 1\n");

    write("services/api/pyproject.toml", [
      "[project]",
      'name = "api-svc"',
      'dependencies = ["fastapi>=0.115.0", "pydantic>=2.0", "SQLAlchemy>=2.0"]',
      "",
      "[project.optional-dependencies]",
      'db = ["alembic>=1.13"]',
      "",
      "[project.scripts]",
      'serve = "uvicorn api.main:app"',
    ].join("\n"));
    write("services/api/pytest.ini", "[pytest]\ntestpaths = tests\n");
    write("services/api/ruff.toml", "line-length = 100\n");
    write("services/api/alembic.ini", "[alembic]\nscript_location = migrations\n");
    write("services/api/setup.py", "from setuptools import setup\nsetup()\n");
    write("services/api/conftest.py", "import pytest\n");
    write("services/api/tests/__init__.py", "");
    write("services/api/tests/helper.py", "def make_client():\n    return None\n");
    write("services/api/test_routes.py", "def test_health():\n    assert True\n");
    write("services/api/routes_test.py", "def test_other():\n    assert True\n");
    write("services/api/tests.py", "def test_standalone():\n    assert True\n");
    write("services/api/app.py", "def run():\n    return True\n");
    write("services/api/types.pyi", "def run() -> bool: ...\n");

    write("workers/etl/requirements.txt", [
      "# core dependencies",
      "-e .",
      "celery==5.4.0 ; python_version >= '3.10'",
      "djangorestframework>=3.15",
    ].join("\n"));
    write("workers/etl/requirements-dev.txt", "pytest==8.3.0\n");

    write("apps/legacy/Pipfile", [
      "[packages]",
      'flask = "*"',
      "",
      "[dev-packages]",
      'pytest = "*"',
      "",
      "[scripts]",
      'start = "flask run"',
    ].join("\n"));
    write("apps/legacy/Pipfile.lock", "{}\n");

    write("tools/poetry_pkg/pyproject.toml", [
      "[tool.poetry]",
      'name = "poetry-pkg"',
      "",
      "[tool.poetry.dependencies]",
      'python = "^3.11"',
      'starlette = "^0.40"',
      "",
      "[tool.poetry.group.dev.dependencies]",
      'pytest = "^8.0"',
      "",
      "[tool.poetry.scripts]",
      'check = "pytest"',
    ].join("\n"));
    write("tools/poetry_pkg/poetry.lock", "[[package]]\n");

    git("init", "-b", "main");
    git("add", ".");
    git("-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "py init");

    const ev = collectEvidence(root);
    const fileKinds = new Map(ev.files.map((f) => [f.path, f.kind]));

    expect(ev.files.some((f) =>
      /(?:^|\/)(?:\.venv|venv|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|vendor)\//.test(f.path),
    )).toBe(false);

    expect(fileKinds.get("pyproject.toml")).toBe("manifest");
    expect(fileKinds.get("uv.lock")).toBe("manifest");
    expect(fileKinds.get("workers/etl/requirements.txt")).toBe("manifest");
    expect(fileKinds.get("workers/etl/requirements-dev.txt")).toBe("manifest");
    expect(fileKinds.get("apps/legacy/Pipfile")).toBe("manifest");
    expect(fileKinds.get("apps/legacy/Pipfile.lock")).toBe("manifest");
    expect(fileKinds.get("services/api/pytest.ini")).toBe("config");
    expect(fileKinds.get("services/api/ruff.toml")).toBe("config");
    expect(fileKinds.get("services/api/alembic.ini")).toBe("config");
    expect(fileKinds.get("services/api/setup.py")).toBe("config");
    expect(fileKinds.get("services/api/conftest.py")).toBe("config");
    expect(fileKinds.get("services/api/tests/__init__.py")).toBe("source");
    expect(fileKinds.get("services/api/types.pyi")).toBe("source");
    expect(fileKinds.get("services/api/app.py")).toBe("source");
    expect(fileKinds.get("services/api/tests/helper.py")).toBe("test");
    expect(fileKinds.get("services/api/test_routes.py")).toBe("test");
    expect(fileKinds.get("services/api/routes_test.py")).toBe("test");
    expect(fileKinds.get("services/api/tests.py")).toBe("test");

    expect(ev.packageManagers).toEqual(["pip", "pipenv", "poetry", "uv"]);
    expect(ev.packages).toEqual([
      {
        path: "apps/legacy/Pipfile",
        directory: "apps/legacy",
        name: null,
        packageManagerField: null,
        detectedManagers: ["pipenv"],
        lockfiles: ["apps/legacy/Pipfile.lock"],
        workspaceRole: "standalone-subproject",
        hasWorkspaces: false,
        scriptNames: ["start"],
        scripts: { start: "flask run" },
        frameworks: ["flask", "pytest"],
        ecosystem: "python",
      },
      {
        path: "pyproject.toml",
        directory: ".",
        name: null,
        packageManagerField: null,
        detectedManagers: ["uv"],
        lockfiles: ["uv.lock"],
        workspaceRole: "workspace-root",
        hasWorkspaces: true,
        scriptNames: [],
        scripts: {},
        frameworks: ["pytest"],
        ecosystem: "python",
      },
      {
        path: "services/api/pyproject.toml",
        directory: "services/api",
        name: "api-svc",
        packageManagerField: null,
        detectedManagers: ["uv"],
        lockfiles: [],
        workspaceRole: "workspace-member",
        hasWorkspaces: false,
        scriptNames: ["serve"],
        scripts: { serve: "uvicorn api.main:app" },
        frameworks: ["alembic", "fastapi", "pydantic", "sqlalchemy"],
        ecosystem: "python",
      },
      {
        path: "tools/poetry_pkg/pyproject.toml",
        directory: "tools/poetry_pkg",
        name: "poetry-pkg",
        packageManagerField: null,
        detectedManagers: ["poetry"],
        lockfiles: ["tools/poetry_pkg/poetry.lock"],
        workspaceRole: "standalone-subproject",
        hasWorkspaces: false,
        scriptNames: ["check"],
        scripts: { check: "pytest" },
        frameworks: ["pytest", "starlette"],
        ecosystem: "python",
      },
      {
        path: "workers/etl/requirements.txt",
        directory: "workers/etl",
        name: null,
        packageManagerField: null,
        detectedManagers: ["pip"],
        lockfiles: [],
        workspaceRole: "standalone-subproject",
        hasWorkspaces: false,
        scriptNames: [],
        scripts: {},
        frameworks: ["celery", "django", "pytest"],
        ecosystem: "python",
      },
    ]);

    const noPy = collectEvidence(root, { includePy: false });
    expect(noPy.files.some((f) => (f.kind === "source" || f.kind === "test") && /\.(?:py|pyi)$/i.test(f.path))).toBe(false);
    expect(noPy.files.some((f) => f.path === "services/api/conftest.py")).toBe(false);
    expect(noPy.files.find((f) => f.path === "services/api/setup.py")?.kind).toBe("config");

    // Mutate member pyproject scripts + deps and verify incremental equivalence + diffEvidence.
    write("services/api/pyproject.toml", [
      "[project]",
      'name = "api-svc"',
      'dependencies = ["fastapi>=0.115.0", "pydantic>=2.0", "SQLAlchemy>=2.0", "celery>=5.4"]',
      "",
      "[project.optional-dependencies]",
      'db = ["alembic>=1.13"]',
      "",
      "[project.scripts]",
      'serve = "uvicorn api.main:app --reload"',
    ].join("\n"));

    const updated = collectEvidence(root, { baseEvidence: ev });
    expect(updated).toEqual(collectEvidence(root));
    const diff = diffEvidence(ev, updated);
    expect(diff.changedPackages).toEqual([
      {
        path: "services/api/pyproject.toml",
        addedScripts: [],
        removedScripts: [],
        changedScripts: [{
          name: "serve",
          before: "uvicorn api.main:app",
          after: "uvicorn api.main:app --reload",
        }],
        addedFrameworks: ["celery"],
        removedFrameworks: [],
        managersChanged: false,
      },
    ]);
  });

  it("extracts Python imports, declarations, FastAPI/Flask/Django routes, polyglot boundaries, incremental parity, and freshness", () => {
    const root = mkdtempSync(join(tmpdir(), "py-extract-"));
    tempPaths.push(root);
    const write = (rel: string, content: string) => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });

    // Polyglot frontend (Next.js)
    write("apps/web/package.json", JSON.stringify({
      name: "web",
      dependencies: { next: "15.0.0", react: "19.0.0" },
    }, null, 2));
    write("apps/web/next.config.ts", [
      "const nextConfig = {",
      "  async rewrites() {",
      '    return [{ source: "/api/:path*", destination: "http://localhost:8000/v1/api/:path*" }];',
      "  },",
      "};",
      "export default nextConfig;",
    ].join("\n"));
    write("apps/web/app/health/route.ts", "export async function GET() { return Response.json({ ok: true }); }\n");

    // Python FastAPI backend using src/ layout
    write("apps/api/pyproject.toml", [
      "[project]",
      'name = "py-api"',
      'dependencies = ["fastapi>=0.115"]',
      "",
      "[tool.setuptools.packages.find]",
      'where = ["src"]',
    ].join("\n"));
    write("apps/api/src/core/__init__.py", "");
    write("apps/api/src/core/typing_only.py", "Alias = dict[str, str]\n");
    write("apps/api/src/core/models.py", [
      '"""Module docstring pretending to have:',
      "import fake_module",
      "def fake_fn():",
      '@app.get("/fake")',
      '"""',
      "from typing import TYPE_CHECKING",
      "",
      "if TYPE_CHECKING:",
      "    from .typing_only import Alias",
      "",
      "# @app.get('/commented-out')",
      "class Item:",
      '    """Class docstring.',
      "    class InnerFake:",
      '    """',
      "    name: str",
      "",
      "async def fetch_item(",
      "    item_id: str,",
      ") -> Item:",
      '    sql = """',
      "    def inside_sql():",
      '    """',
      "    return Item()",
      "",
      "# section header after fetch_item",
      "def helper_sync(x: int) -> int: return x + 1",
    ].join("\n"));
    write("apps/api/src/core/routers/__init__.py", "");
    write("apps/api/src/core/routers/items.py", [
      "from fastapi import APIRouter",
      "",
      'router = APIRouter(prefix="/items")',
      "",
      '@router.get("/{item_id}")',
      "async def get_item(item_id: str):",
      "    return {'id': item_id}",
      "",
      '@router.api_route("/batch", methods=["POST", "DELETE"])',
      "def batch_items():",
      "    return {'ok': True}",
    ].join("\n"));
    write("apps/api/src/core/main.py", [
      "from fastapi import FastAPI",
      "from .routers import items",
      "from core.models import (",
      "    Item,",
      ")",
      "",
      'app = FastAPI(root_path="/v1")',
      'app.include_router(items.router, prefix="/api")',
      "",
      '@app.get("/health")',
      "def health():",
      "    return {'status': 'ok'}",
    ].join("\n"));
    write("apps/api/tests/test_items.py", [
      "from fastapi import FastAPI",
      "fake_app = FastAPI()",
      '@fake_app.get("/should-not-appear")',
      "def test_dummy():",
      "    assert True",
    ].join("\n"));

    // Flask Blueprint
    write("apps/flask_svc/bp.py", [
      "from flask import Blueprint",
      'bp = Blueprint("admin", __name__, url_prefix="/admin")',
      '@bp.route("/users", methods=["GET", "POST"])',
      "def users():",
      "    return []",
      '@bp.get("/ping")',
      "def ping():",
      "    return 'pong'",
    ].join("\n"));
    write("apps/flask_svc/app.py", [
      "from flask import Flask",
      "from .bp import bp",
      "app = Flask(__name__)",
      'app.register_blueprint(bp, url_prefix="/flask")',
    ].join("\n"));

    // Django URL patterns + nested include
    write("apps/dj/shop/urls.py", [
      "from django.urls import path, re_path",
      "from . import views",
      "",
      "urlpatterns = [",
      '    path("orders/<int:pk>/", views.order_detail),',
      '    re_path(r"^legacy/$", views.legacy),',
      "]",
    ].join("\n"));
    write("apps/dj/project/urls.py", [
      "from django.urls import include, path",
      "",
      "urlpatterns = [",
      '    path("shop/", include("shop.urls")),',
      "]",
    ].join("\n"));
    write("apps/dj/manage.py", "#!/usr/bin/env python\n");

    git("init", "-b", "main");
    git("add", ".");
    git("-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "polyglot init");

    const ev = collectEvidence(root);

    // Check resolved & typeOnly Python imports
    expect(ev.imports).toEqual(expect.arrayContaining([
      {
        source: { path: "apps/api/src/core/models.py", startLine: 9, endLine: 9 },
        specifier: ".typing_only",
        target: "apps/api/src/core/typing_only.py",
        typeOnly: true,
      },
      {
        source: { path: "apps/api/src/core/main.py", startLine: 1, endLine: 1 },
        specifier: "fastapi",
        target: null,
        typeOnly: false,
      },
      {
        source: { path: "apps/api/src/core/main.py", startLine: 2, endLine: 2 },
        specifier: ".routers.items",
        target: "apps/api/src/core/routers/items.py",
        typeOnly: false,
      },
      {
        source: { path: "apps/api/src/core/main.py", startLine: 3, endLine: 5 },
        specifier: "core.models",
        target: "apps/api/src/core/models.py",
        typeOnly: false,
      },
      {
        source: { path: "apps/flask_svc/app.py", startLine: 2, endLine: 2 },
        specifier: ".bp",
        target: "apps/flask_svc/bp.py",
        typeOnly: false,
      },
    ]));
    expect(ev.imports.some((i) => i.specifier === "fake_module")).toBe(false);

    // Check declarations & exact line spans (comment/docstring immunity)
    expect(ev.declarations).toEqual(expect.arrayContaining([
      { kind: "class", name: "Item", source: { path: "apps/api/src/core/models.py", startLine: 12, endLine: 16 } },
      { kind: "function", name: "fetch_item", source: { path: "apps/api/src/core/models.py", startLine: 18, endLine: 24 } },
      { kind: "function", name: "helper_sync", source: { path: "apps/api/src/core/models.py", startLine: 27, endLine: 27 } },
    ]));
    expect(ev.declarations.some((d) => d.name === "fake_fn" || d.name === "InnerFake" || d.name === "inside_sql")).toBe(false);

    // Check polyglot httpBoundaries
    expect(ev.httpBoundaries?.proxies).toEqual([
      expect.objectContaining({
        framework: "next-rewrite",
        sourcePath: "/api/:path*",
        destination: "http://localhost:8000/v1/api/:path*",
      }),
    ]);
    expect(ev.httpBoundaries?.appPrefixes).toEqual(expect.arrayContaining([
      expect.objectContaining({ framework: "fastapi", globalPrefix: "/v1", directory: "apps/api" }),
      expect.objectContaining({ framework: "fastapi", globalPrefix: "/api", directory: "apps/api" }),
      expect.objectContaining({ framework: "flask", globalPrefix: "/flask" }),
      expect.objectContaining({ framework: "django", globalPrefix: "/shop" }),
    ]));
    expect(ev.httpBoundaries?.routes).toEqual(expect.arrayContaining([
      expect.objectContaining({ framework: "next-app-router", method: "GET", fullPathHint: "/health" }),
      expect.objectContaining({ framework: "fastapi", method: "GET", localPath: "/health", mountPrefix: "/v1", fullPathHint: "/v1/health" }),
      expect.objectContaining({ framework: "fastapi", method: "GET", localPath: "/{item_id}", mountPrefix: "/v1/api/items", fullPathHint: "/v1/api/items/{item_id}" }),
      expect.objectContaining({ framework: "fastapi", method: "POST", localPath: "/batch", mountPrefix: "/v1/api/items", fullPathHint: "/v1/api/items/batch" }),
      expect.objectContaining({ framework: "fastapi", method: "DELETE", localPath: "/batch", mountPrefix: "/v1/api/items", fullPathHint: "/v1/api/items/batch" }),
      expect.objectContaining({ framework: "flask", method: "GET", localPath: "/users", mountPrefix: "/flask/admin", fullPathHint: "/flask/admin/users" }),
      expect.objectContaining({ framework: "flask", method: "POST", localPath: "/users", mountPrefix: "/flask/admin", fullPathHint: "/flask/admin/users" }),
      expect.objectContaining({ framework: "flask", method: "GET", localPath: "/ping", mountPrefix: "/flask/admin", fullPathHint: "/flask/admin/ping" }),
      {
        source: { path: "apps/dj/shop/urls.py", startLine: 5, endLine: 5 },
        framework: "django",
        method: "ALL",
        localPath: "/orders/<int:pk>",
        mountPrefix: "/shop",
        fullPathHint: "/shop/orders/<int:pk>",
      },
      {
        source: { path: "apps/dj/shop/urls.py", startLine: 6, endLine: 6 },
        framework: "django",
        method: "ALL",
        localPath: "/legacy",
        mountPrefix: "/shop",
        fullPathHint: "/shop/legacy",
      },
    ]));
    expect(ev.httpBoundaries?.routes.some((r) => r.localPath === "/fake" || r.localPath === "/commented-out" || r.localPath === "/should-not-appear")).toBe(false);

    // Incremental parity: clean run, leaf .py edit, hub .py edit, add & remove .py file.
    expect(collectEvidence(root, { baseEvidence: ev })).toEqual(ev);

    const modelsPath = join(root, "apps/api/src/core/models.py");
    writeFileSync(modelsPath, `# top banner 1\n# top banner 2\n${readFileSync(modelsPath, "utf8")}`);
    git("mv", "apps/api/tests/test_items.py", "apps/api/tests/items_test.py");
    git("add", ".");
    git("-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "leaf py shift and rename");

    const afterLeafEdit = collectEvidence(root, { baseEvidence: ev });
    expect(afterLeafEdit).toEqual(collectEvidence(root));

    // Freshness & refreshBrief on Python citations + renamed Python test file.
    const pyBrief = briefSchema.parse({
      formatVersion: 3,
      title: "Polyglot Py+Next Onboarding",
      locale: "en",
      overview: {
        text: "Next.js web fronts the FastAPI models module.",
        status: "observed",
        evidence: [{ path: "apps/api/src/core/models.py", startLine: 18, endLine: 24 }],
      },
      stack: [
        {
          text: "FastAPI backend declared in pyproject.toml.",
          status: "observed",
          evidence: [{ path: "apps/api/pyproject.toml", startLine: 1, endLine: 3 }],
        },
      ],
      localSetup: {
        prerequisites: [],
        steps: [
          {
            text: "Inspect pyproject manifest for backend config.",
            status: "observed",
            evidence: [{ path: "apps/api/pyproject.toml", startLine: 1, endLine: 3 }],
            cwd: "apps/api",
            command: "cat pyproject.toml",
            riskLevel: "safe",
            sideEffects: ["none"],
            requiresConfirmation: false,
          },
        ],
        blockers: [],
      },
      firstTask: {
        title: "Verify test helper",
        goal: "Run item tests and confirm models stay intact.",
        files: [
          {
            text: "Item model definition.",
            status: "observed",
            evidence: [{ path: "apps/api/src/core/models.py", startLine: 12, endLine: 16 }],
          },
        ],
        tests: [
          {
            id: "py_test",
            text: "Run Python item test.",
            status: "observed",
            evidence: [{ path: "apps/api/tests/test_items.py", startLine: 4, endLine: 5 }],
            cwd: "apps/api",
            command: "echo test",
            riskLevel: "safe",
            sideEffects: ["none"],
            requiresConfirmation: false,
            resultCheck: {
              kind: "node-test",
              minimumPassed: 1,
              expectedTests: [{ path: "apps/api/tests/test_items.py", fullName: "test_dummy" }],
            },
          },
        ],
        criteria: [
          {
            text: "Item tests pass.",
            status: "observed",
            evidence: [{ path: "apps/api/tests/test_items.py", startLine: 4, endLine: 5 }],
            verification: { kind: "tests", ids: ["py_test"] },
          },
        ],
        blockers: [],
      },
      components: [
        {
          id: "api",
          name: "FastAPI Core",
          text: "FastAPI application mounts item routes.",
          status: "observed",
          evidence: [{ path: "apps/api/src/core/main.py", startLine: 7, endLine: 8 }],
        },
      ],
      connections: [],
      flow: {
        name: "Health check flow",
        steps: [
          {
            from: "api",
            to: "api",
            text: "App handles health endpoint.",
            status: "observed",
            evidence: [{ path: "apps/api/src/core/main.py", startLine: 10, endLine: 12 }],
          },
        ],
      },
      rules: [],
      openQuestions: [],
    });

    const refreshed = refreshBrief({
      directory: root,
      oldEvidence: ev,
      oldBrief: pyBrief,
      newEvidence: afterLeafEdit,
      strict: true,
    });
    expect(refreshed.freshnessBefore.overallStatus).toBe("stale");
    expect(refreshed.appliedShifts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        claimPath: "overview",
        from: { path: "apps/api/src/core/models.py", startLine: 18, endLine: 24 },
        to: { path: "apps/api/src/core/models.py", startLine: 20, endLine: 26 },
      }),
      expect.objectContaining({
        claimPath: "firstTask.tests[0]",
        from: { path: "apps/api/tests/test_items.py", startLine: 4, endLine: 5 },
        to: { path: "apps/api/tests/items_test.py", startLine: 4, endLine: 5 },
      }),
    ]));
    expect(refreshed.updatedExpectedTests).toEqual([
      {
        claimPath: "firstTask.tests[0]",
        from: "apps/api/tests/test_items.py",
        to: "apps/api/tests/items_test.py",
      },
    ]);
    expect(refreshed.freshnessAfter.overallStatus).toBe("fresh");

    // Hub .py edit + add/remove .py file incremental parity.
    write("apps/api/src/core/main.py", [
      "from fastapi import FastAPI",
      "from .routers import items",
      'app = FastAPI(root_path="/v2")',
      'app.include_router(items.router, prefix="/api")',
    ].join("\n"));
    write("apps/api/src/core/extra.py", "def extra():\n    return 1\n");
    const afterHubAndAdd = collectEvidence(root, { baseEvidence: afterLeafEdit });
    expect(afterHubAndAdd).toEqual(collectEvidence(root));
    expect(afterHubAndAdd.httpBoundaries?.routes).toEqual(expect.arrayContaining([
      expect.objectContaining({ framework: "fastapi", fullPathHint: "/v2/api/items/{item_id}" }),
    ]));

    rmSync(join(root, "apps/api/src/core/extra.py"));
    const afterRemove = collectEvidence(root, { baseEvidence: afterHubAndAdd });
    expect(afterRemove).toEqual(collectEvidence(root));

    // CLI `--no-py` flag check via compiled entrypoint.
    const cliOut = join(root, "no-py-evidence.json");
    const cliResult = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../dist/scripts/collect-repo.js", import.meta.url)), root, cliOut, "--no-py"],
      { encoding: "utf8" },
    );
    expect(cliResult.status).toBe(0);
    const cliEv = JSON.parse(readFileSync(cliOut, "utf8"));
    expect(cliEv.files.some((f: { path: string }) => /\.(?:py|pyi)$/i.test(f.path))).toBe(false);
    expect(cliEv.files.some((f: { path: string }) => f.path === "apps/web/app/health/route.ts")).toBe(true);
  });

  it("discovers Go workspaces, modules, lockfiles, configs, exclusions, and --no-go", () => {
    const root = mkdtempSync(join(tmpdir(), "go-discovery-"));
    tempPaths.push(root);
    const write = (rel: string, content: string) => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });

    write("vendor/example.com/dep/dep.go", "package dep\nfunc Ignored() {}\n");
    write(".golangci.yml", "run:\n  timeout: 3m\n");
    write(".goreleaser.yml", "version: 2\n");
    write("sqlc.yaml", "version: '2'\n");

    write("go.work", [
      "go 1.23",
      "",
      "use (",
      "  ./services/orders",
      "  ./pkg/shared",
      ")",
    ].join("\n"));
    write("services/orders/go.mod", [
      "module github.com/acme/orders",
      "",
      "go 1.23",
      "",
      "require (",
      "  github.com/gin-gonic/gin v1.10.0",
      "  gorm.io/gorm v1.25.10",
      "  github.com/stretchr/testify v1.9.0 // indirect",
      ")",
    ].join("\n"));
    write("services/orders/go.sum", "github.com/gin-gonic/gin v1.10.0 h1:abc=\n");
    write("services/orders/orders.go", "package orders\nfunc List() {}\n");
    write("services/orders/orders_test.go", "package orders\nfunc TestList() {}\n");
    write("pkg/shared/go.mod", "module github.com/acme/shared\ngo 1.23\n");
    write("pkg/shared/id.go", "package shared\nfunc NewID() string { return \"1\" }\n");
    write("tools/echocli/go.mod", [
      "module github.com/acme/echocli",
      "go 1.23",
      "require github.com/labstack/echo/v4 v4.12.0",
      "require github.com/gofiber/fiber/v2 v2.52.5",
      "require github.com/go-chi/chi/v5 v5.1.0",
      "require github.com/gorilla/mux v1.8.1",
      "require github.com/sqlc-dev/sqlc v1.27.0",
    ].join("\n"));
    write("tools/echocli/main.go", "package main\nfunc main() {}\n");

    git("init", "-b", "main");
    git("add", ".");
    git("-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "go init");

    const ev = collectEvidence(root);
    const fileKinds = new Map(ev.files.map((f) => [f.path, f.kind]));

    expect(ev.files.some((f) => f.path.startsWith("vendor/"))).toBe(false);
    expect(fileKinds.get("go.work")).toBe("manifest");
    expect(fileKinds.get("services/orders/go.mod")).toBe("manifest");
    expect(fileKinds.get("services/orders/go.sum")).toBe("manifest");
    expect(fileKinds.get(".golangci.yml")).toBe("config");
    expect(fileKinds.get(".goreleaser.yml")).toBe("config");
    expect(fileKinds.get("sqlc.yaml")).toBe("config");
    expect(fileKinds.get("services/orders/orders.go")).toBe("source");
    expect(fileKinds.get("services/orders/orders_test.go")).toBe("test");

    expect(ev.packageManagers).toEqual(["go"]);
    expect(ev.packages).toEqual([
      {
        path: "go.work",
        directory: ".",
        name: null,
        packageManagerField: null,
        detectedManagers: ["go"],
        lockfiles: [],
        workspaceRole: "workspace-root",
        hasWorkspaces: true,
        scriptNames: [],
        scripts: {},
        frameworks: [],
        ecosystem: "go",
      },
      {
        path: "pkg/shared/go.mod",
        directory: "pkg/shared",
        name: "github.com/acme/shared",
        packageManagerField: null,
        detectedManagers: ["go"],
        lockfiles: [],
        workspaceRole: "workspace-member",
        hasWorkspaces: false,
        scriptNames: [],
        scripts: {},
        frameworks: [],
        ecosystem: "go",
      },
      {
        path: "services/orders/go.mod",
        directory: "services/orders",
        name: "github.com/acme/orders",
        packageManagerField: null,
        detectedManagers: ["go"],
        lockfiles: ["services/orders/go.sum"],
        workspaceRole: "workspace-member",
        hasWorkspaces: false,
        scriptNames: [],
        scripts: {},
        frameworks: ["gin", "gorm", "testify"],
        ecosystem: "go",
      },
      {
        path: "tools/echocli/go.mod",
        directory: "tools/echocli",
        name: "github.com/acme/echocli",
        packageManagerField: null,
        detectedManagers: ["go"],
        lockfiles: [],
        workspaceRole: "standalone-subproject",
        hasWorkspaces: false,
        scriptNames: [],
        scripts: {},
        frameworks: ["chi", "echo", "fiber", "gorilla-mux", "sqlc"],
        ecosystem: "go",
      },
    ]);

    const noGo = collectEvidence(root, { includeGo: false });
    expect(noGo.files.some((f) => /\.go$/i.test(f.path))).toBe(false);

    const cliOut = join(root, "no-go.json");
    const cliRes = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../dist/scripts/collect-repo.js", import.meta.url)), root, cliOut, "--no-go"],
      { encoding: "utf8" },
    );
    expect(cliRes.status).toBe(0);
    const cliEv = JSON.parse(readFileSync(cliOut, "utf8"));
    expect(cliEv.files.some((f: { path: string }) => /\.go$/i.test(f.path))).toBe(false);

    // Mutate go.mod framework dependency and verify incremental invalidation + diffEvidence.
    write("pkg/shared/go.mod", "module github.com/acme/shared\ngo 1.23\nrequire gorm.io/gorm v1.25.10\n");
    const updated = collectEvidence(root, { baseEvidence: ev });
    expect(updated).toEqual(collectEvidence(root));
    const diff = diffEvidence(ev, updated);
    expect(diff.changedPackages).toEqual([
      {
        path: "pkg/shared/go.mod",
        addedScripts: [],
        removedScripts: [],
        changedScripts: [],
        addedFrameworks: ["gorm"],
        removedFrameworks: [],
        managersChanged: false,
      },
    ]);
  });

  it("extracts Go imports, declarations, net/http/Gin/Echo/Fiber/Chi HTTP boundaries, polyglot Vite proxy, and incremental parity", () => {
    const root = mkdtempSync(join(tmpdir(), "go-extract-"));
    tempPaths.push(root);
    const write = (rel: string, content: string) => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });

    // Polyglot frontend (Vite proxy)
    write("web/package.json", JSON.stringify({ name: "web", dependencies: { vite: "6.0.0" } }));
    write("web/vite.config.ts", [
      "export default {",
      "  server: {",
      '    proxy: { "/api": { target: "http://localhost:8080" } },',
      "  },",
      "};",
    ].join("\n"));
    write("web/src/client.ts", 'export function ping() { return "/api/v1/orders/list"; }\n');

    write("go.mod", [
      "module github.com/acme/api",
      "go 1.23",
      "require (",
      "  github.com/gin-gonic/gin v1.10.0",
      "  github.com/labstack/echo/v4 v4.12.0",
      "  github.com/gofiber/fiber/v2 v2.52.5",
      "  github.com/go-chi/chi/v5 v5.1.0",
      ")",
    ].join("\n"));

    write("internal/orders/helper.go", "package orders\nfunc formatID(id string) string { return id }\n");
    write("internal/orders/orders.go", [
      "package orders",
      'import "github.com/gin-gonic/gin"',
      "",
      "/* Block comment pretending:",
      'import "fake/pkg"',
      "func FakeComment() {}",
      "*/",
      "const query = `",
      "func FakeInsideBacktick() {}",
      'r.GET("/fake-raw", noop)',
      "`",
      "",
      "type Order struct {",
      "    ID string",
      "}",
      "",
      "type Repository interface {",
      "    Find(id string) Order",
      "}",
      "",
      "type (",
      "    OrderID string",
      "    Finder interface {",
      "        Get() Order",
      "    }",
      ")",
      "",
      "type Server struct{}",
      "",
      "func (s *Server) Detail(",
      "    c *gin.Context,",
      ") {",
      "    _ = formatID(\"1\")",
      "}",
      "",
      "func Register(rg *gin.RouterGroup) {",
      '    rg.GET("/list", noop)',
      "}",
    ].join("\n"));
    write("internal/orders/orders_test.go", [
      "package orders",
      'import "github.com/gin-gonic/gin"',
      "func TestOrders() {",
      "    r := gin.New()",
      '    r.GET("/should-not-appear", nil)',
      "}",
    ].join("\n"));

    write("internal/users/routes.go", [
      "package users",
      'import "github.com/go-chi/chi/v5"',
      "func Router() chi.Router {",
      "    r := chi.NewRouter()",
      '    r.Get("/profile", profileHandler)',
      "    return r",
      "}",
    ].join("\n"));

    write("cmd/server/main.go", [
      "package main",
      "",
      "import (",
      '    "net/http"',
      '    "github.com/gin-gonic/gin"',
      '    "github.com/labstack/echo/v4"',
      '    "github.com/gofiber/fiber/v2"',
      '    "github.com/go-chi/chi/v5"',
      '    "github.com/acme/api/internal/orders"',
      '    "github.com/acme/api/internal/users"',
      ")",
      "",
      "func setupServers() {",
      "    // net/http",
      "    mux := http.NewServeMux()",
      '    mux.HandleFunc("GET /items/{id}", itemHandler)',
      '    http.HandleFunc("/healthz", healthHandler)',
      "",
      "    // Gin + group + chain + cross-package helper",
      "    r := gin.Default()",
      '    v1 := r.Group("/api/v1")',
      '    v1.POST("/orders", createOrder)',
      '    orders.Register(v1)',
      '    r.Group("/chained").GET("/ping", pingHandler)',
      "    _ = cache.Get(\"skip-non-http-single-arg\")",
      "",
      "    // Echo",
      "    e := echo.New()",
      '    e.Group("/echo-api").GET("/status", statusHandler)',
      '    e.Add("DELETE", "/echo/item", deleteHandler)',
      "",
      "    // Fiber",
      "    app := fiber.New()",
      '    fv := app.Group("/fiber", authMiddleware)',
      '    fv.Post("/submit", submitHandler)',
      "",
      "    // Chi Route + nested Route + Mount + Method",
      "    cr := chi.NewRouter()",
      '    cr.Route("/chi", func(api chi.Router) {',
      '        api.Route("/v2", func(v2 chi.Router) {',
      '            v2.Get("/users", listUsersHandler)',
      "        })",
      "    })",
      '    cr.Method("PUT", "/chi/put", putHandler)',
      '    cr.Mount("/mounted", users.Router())',
      "}",
    ].join("\n"));

    git("init", "-b", "main");
    git("add", ".");
    git("-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "go extract init");

    const ev = collectEvidence(root);

    // Imports resolution (<dirname>.go precedence: orders.go over helper.go) & external/comment immunity
    expect(ev.imports).toEqual(expect.arrayContaining([
      {
        source: { path: "cmd/server/main.go", startLine: 4, endLine: 4 },
        specifier: "net/http",
        target: null,
        typeOnly: false,
      },
      {
        source: { path: "cmd/server/main.go", startLine: 9, endLine: 9 },
        specifier: "github.com/acme/api/internal/orders",
        target: "internal/orders/orders.go",
        typeOnly: false,
      },
      {
        source: { path: "cmd/server/main.go", startLine: 10, endLine: 10 },
        specifier: "github.com/acme/api/internal/users",
        target: "internal/users/routes.go",
        typeOnly: false,
      },
    ]));
    expect(ev.imports.some((i) => i.specifier === "fake/pkg")).toBe(false);

    // Declarations: structs, interfaces, grouped types, receiver methods, functions + exact line spans
    expect(ev.declarations).toEqual(expect.arrayContaining([
      { kind: "type", name: "Order", source: { path: "internal/orders/orders.go", startLine: 13, endLine: 15 } },
      { kind: "interface", name: "Repository", source: { path: "internal/orders/orders.go", startLine: 17, endLine: 19 } },
      { kind: "type", name: "OrderID", source: { path: "internal/orders/orders.go", startLine: 22, endLine: 22 } },
      { kind: "interface", name: "Finder", source: { path: "internal/orders/orders.go", startLine: 23, endLine: 25 } },
      { kind: "type", name: "Server", source: { path: "internal/orders/orders.go", startLine: 28, endLine: 28 } },
      { kind: "function", name: "Server.Detail", source: { path: "internal/orders/orders.go", startLine: 30, endLine: 34 } },
      { kind: "function", name: "Register", source: { path: "internal/orders/orders.go", startLine: 36, endLine: 38 } },
      { kind: "function", name: "setupServers", source: { path: "cmd/server/main.go", startLine: 13, endLine: 46 } },
    ]));
    expect(ev.declarations.some((d) => d.name === "FakeComment" || d.name === "FakeInsideBacktick")).toBe(false);

    // Polyglot Vite proxy + all 5 Go frameworks
    expect(ev.httpBoundaries?.proxies).toEqual([
      expect.objectContaining({
        framework: "vite-proxy",
        sourcePath: "/api",
        destination: "http://localhost:8080",
      }),
    ]);
    expect(ev.httpBoundaries?.routes).toEqual(expect.arrayContaining([
      expect.objectContaining({ framework: "net-http", method: "GET", localPath: "/items/{id}", fullPathHint: "/items/{id}" }),
      expect.objectContaining({ framework: "net-http", method: "ALL", localPath: "/healthz", fullPathHint: "/healthz" }),
      expect.objectContaining({ framework: "gin", method: "POST", localPath: "/orders", mountPrefix: "/api/v1", fullPathHint: "/api/v1/orders" }),
      expect.objectContaining({ framework: "gin", method: "GET", localPath: "/list", mountPrefix: "/api/v1", fullPathHint: "/api/v1/list" }),
      expect.objectContaining({ framework: "gin", method: "GET", localPath: "/ping", mountPrefix: "/chained", fullPathHint: "/chained/ping" }),
      expect.objectContaining({ framework: "echo", method: "GET", localPath: "/status", mountPrefix: "/echo-api", fullPathHint: "/echo-api/status" }),
      expect.objectContaining({ framework: "echo", method: "DELETE", localPath: "/echo/item", fullPathHint: "/echo/item" }),
      expect.objectContaining({ framework: "fiber", method: "POST", localPath: "/submit", mountPrefix: "/fiber", fullPathHint: "/fiber/submit" }),
      expect.objectContaining({ framework: "chi", method: "GET", localPath: "/users", mountPrefix: "/chi/v2", fullPathHint: "/chi/v2/users" }),
      expect.objectContaining({ framework: "chi", method: "PUT", localPath: "/chi/put", fullPathHint: "/chi/put" }),
      expect.objectContaining({ framework: "chi", method: "GET", localPath: "/profile", mountPrefix: "/mounted", fullPathHint: "/mounted/profile" }),
    ]));
    expect(ev.httpBoundaries?.routes.some((r) =>
      r.localPath === "/fake-raw" || r.localPath === "/should-not-appear" || r.localPath.includes("skip-non-http"),
    )).toBe(false);

    // Incremental parity: clean, leaf edit, hub edit, add & remove .go file
    expect(collectEvidence(root, { baseEvidence: ev })).toEqual(ev);

    const helperPath = join(root, "internal/orders/helper.go");
    writeFileSync(helperPath, `// top comment 1\n// top comment 2\n${readFileSync(helperPath, "utf8")}`);
    git("mv", "internal/orders/orders_test.go", "internal/orders/orders_unit_test.go");
    git("add", ".");
    git("-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "go leaf shift");

    const afterLeaf = collectEvidence(root, { baseEvidence: ev });
    expect(afterLeaf).toEqual(collectEvidence(root));

    // Refresh shifted Go citation & renamed *_test.go
    const goBrief = briefSchema.parse({
      formatVersion: 3,
      title: "Polyglot Go Onboarding",
      locale: "en",
      overview: {
        text: "Helper formats order identifiers.",
        status: "observed",
        evidence: [{ path: "internal/orders/helper.go", startLine: 2, endLine: 2 }],
      },
      stack: [
        {
          text: "Go module uses Gin, Echo, Fiber, and Chi.",
          status: "observed",
          evidence: [{ path: "go.mod", startLine: 1, endLine: 3 }],
        },
      ],
      localSetup: {
        prerequisites: [],
        steps: [
          {
            text: "Build Go packages locally.",
            status: "observed",
            evidence: [{ path: "go.mod", startLine: 1, endLine: 2 }],
            cwd: ".",
            command: "go build ./...",
            riskLevel: "safe",
            sideEffects: ["none"],
            requiresConfirmation: false,
          },
        ],
        blockers: [],
      },
      firstTask: {
        title: "Verify orders test",
        goal: "Run unit tests for orders package.",
        files: [
          {
            text: "Orders package module.",
            status: "observed",
            evidence: [{ path: "internal/orders/orders.go", startLine: 13, endLine: 15 }],
          },
        ],
        tests: [
          {
            id: "go_test",
            text: "Run orders Go test.",
            status: "observed",
            evidence: [{ path: "internal/orders/orders_test.go", startLine: 3, endLine: 6 }],
            cwd: ".",
            command: "go test ./internal/orders",
            riskLevel: "safe",
            sideEffects: ["none"],
            requiresConfirmation: false,
            resultCheck: { kind: "summary", expected: "PASS" },
          },
        ],
        criteria: [
          {
            text: "Orders tests pass.",
            status: "observed",
            evidence: [{ path: "internal/orders/orders_test.go", startLine: 3, endLine: 6 }],
            verification: { kind: "tests", ids: ["go_test"] },
          },
        ],
        blockers: [],
      },
      components: [
        {
          id: "api",
          name: "Go Server",
          text: "Server wires all routers.",
          status: "observed",
          evidence: [{ path: "cmd/server/main.go", startLine: 13, endLine: 46 }],
        },
      ],
      connections: [],
      flow: {
        name: "Order creation flow",
        steps: [
          {
            from: "api",
            to: "api",
            text: "Gin handles order POST route.",
            status: "observed",
            evidence: [{ path: "cmd/server/main.go", startLine: 21, endLine: 21 }],
          },
        ],
      },
      rules: [],
      openQuestions: [],
    });

    const refreshed = refreshBrief({
      directory: root,
      oldEvidence: ev,
      oldBrief: goBrief,
      newEvidence: afterLeaf,
      strict: true,
    });
    expect(refreshed.freshnessBefore.overallStatus).toBe("shifted");
    expect(refreshed.appliedShifts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        claimPath: "overview",
        from: { path: "internal/orders/helper.go", startLine: 2, endLine: 2 },
        to: { path: "internal/orders/helper.go", startLine: 4, endLine: 4 },
      }),
      expect.objectContaining({
        claimPath: "firstTask.tests[0]",
        from: { path: "internal/orders/orders_test.go", startLine: 3, endLine: 6 },
        to: { path: "internal/orders/orders_unit_test.go", startLine: 3, endLine: 6 },
      }),
    ]));
    expect(refreshed.freshnessAfter.overallStatus).toBe("fresh");

    // Hub edit (route prefix change) + add .go file + remove .go file incremental parity
    write("cmd/server/main.go", readFileSync(join(root, "cmd/server/main.go"), "utf8").replace('"/api/v1"', '"/api/v2"'));
    write("internal/orders/extra.go", "package orders\nfunc Extra() {}\n");
    const afterHubAndAdd = collectEvidence(root, { baseEvidence: afterLeaf });
    expect(afterHubAndAdd).toEqual(collectEvidence(root));
    expect(afterHubAndAdd.httpBoundaries?.routes).toEqual(expect.arrayContaining([
      expect.objectContaining({ framework: "gin", fullPathHint: "/api/v2/orders" }),
    ]));

    rmSync(join(root, "internal/orders/extra.go"));
    const afterRemove = collectEvidence(root, { baseEvidence: afterHubAndAdd });
    expect(afterRemove).toEqual(collectEvidence(root));
  });

  it("enforces Python and Go command safety rules without false positives on read-only checks", () => {
    const destructiveCmds = [
      "python manage.py flush",
      "uv run python manage.py flush --noinput",
      "alembic downgrade -1",
      "flask db downgrade",
      "goose -dir db/migrations reset",
      'migrate -path ./migrations -database "$DB_URL" drop',
    ];
    for (const cmd of destructiveCmds) {
      const res = inspectCommandSafety(cmd);
      expect(res.detectedRiskLevel, cmd).toBe("destructive");
      expect(res.detectedSideEffects, cmd).toContain("resets-data");
      expect(res.requiresSafetyTagInStrict, cmd).toBe(true);
      expect(() =>
        validateCommandSafetyDeclaration(cmd, { riskLevel: "safe", sideEffects: ["none"] }, res, { strict: true }),
      ).toThrow();
      expect(() =>
        validateCommandSafetyDeclaration(cmd, {}, res, { strict: true }),
      ).toThrow(/Strict mode requires safety metadata/);
    }

    const migrationCmds = [
      "alembic upgrade head",
      "python3 manage.py migrate",
      "python -m flask db upgrade",
      "goose -dir migrations up",
      'migrate -path ./migrations -database "$DB_URL" up',
    ];
    for (const cmd of migrationCmds) {
      const res = inspectCommandSafety(cmd);
      expect(res.detectedRiskLevel, cmd).toBe("caution");
      expect(res.detectedSideEffects, cmd).toContain("db-mutation");
      expect(res.requiresSafetyTagInStrict, cmd).toBe(true);
      expect(() =>
        validateCommandSafetyDeclaration(cmd, { riskLevel: "safe", sideEffects: ["none"] }, res, { strict: true }),
      ).toThrow();
    }

    const cacheClean = inspectCommandSafety("go clean -modcache");
    expect(cacheClean.detectedRiskLevel).toBe("caution");
    expect(cacheClean.detectedSideEffects).toContain("writes-files");
    expect(cacheClean.requiresSafetyTagInStrict).toBe(true);

    const installCmds = [
      "pip install -r requirements.txt",
      "uv sync",
      "poetry install",
      "go mod download",
      "go install ./cmd/api",
    ];
    for (const cmd of installCmds) {
      const res = inspectCommandSafety(cmd);
      expect(res.detectedRiskLevel, cmd).toBe("caution");
      expect(res.detectedSideEffects, cmd).toContain("installs-deps");
      expect(res.requiresSafetyTagInStrict, cmd).toBe(false);
    }

    const readOnlyCmds = [
      "pytest -q",
      "mypy src",
      "ruff check .",
      "alembic current",
      "alembic check",
      "python manage.py check",
      "go test -json ./...",
      "go vet ./...",
      "goose status",
      "migrate version",
      'echo "alembic upgrade head"',
    ];
    for (const cmd of readOnlyCmds) {
      const res = inspectCommandSafety(cmd);
      expect(res.detectedRiskLevel, cmd).toBe("safe");
      expect(res.detectedSideEffects, cmd).toEqual(["none"]);
      expect(res.requiresSafetyTagInStrict, cmd).toBe(false);
    }
  });

  it("renders and validates pytest-junit XML guards including subproject classname matching, src layout, and skip/error rejection", () => {
    const root = mkdtempSync(join(tmpdir(), "pytest-junit-guard-"));
    tempPaths.push(root);
    const write = (rel: string, content: string) => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };

    write("pyproject.toml", '[tool.uv.workspace]\nmembers = ["services/*"]\n');
    write("services/api/pyproject.toml", '[project]\nname = "api"\ndependencies = ["pytest>=8.0"]\n');
    write("services/api/src/pkg/__init__.py", "");
    write("services/api/tests/__init__.py", "");
    write("services/api/tests/test_orders.py", [
      "class TestCheckout:",
      "    def test_total(self):",
      "        assert 1 + 1 == 2",
      "",
      "def test_valid():",
      "    assert True",
    ].join("\n"));
    write("services/api/src/pkg/test_auth.py", "def test_login():\n    assert True\n");

    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    git("init", "-b", "main");
    git("add", ".");
    git("-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "pytest guard init");

    const inventory = collectEvidence(root);
    const pyBrief = briefSchema.parse({
      formatVersion: 3,
      title: "Pytest Guard Fixture",
      locale: "en",
      overview: {
        text: "API service tested via pytest.",
        status: "observed",
        evidence: [{ path: "services/api/pyproject.toml", startLine: 1, endLine: 2 }],
      },
      stack: [
        {
          text: "Python API uses pytest.",
          status: "observed",
          evidence: [{ path: "services/api/pyproject.toml", startLine: 1, endLine: 2 }],
        },
      ],
      localSetup: {
        prerequisites: [],
        steps: [
          {
            text: "Show Python version.",
            status: "observed",
            evidence: [{ path: "services/api/pyproject.toml", startLine: 1, endLine: 2 }],
            cwd: ".",
            command: "python3 --version",
            riskLevel: "safe",
            sideEffects: ["none"],
            requiresConfirmation: false,
          },
        ],
        blockers: [],
      },
      firstTask: {
        title: "Verify checkout and auth tests",
        goal: "Run pytest guard accurately.",
        files: [
          {
            text: "Inspect checkout tests.",
            status: "observed",
            evidence: [{ path: "services/api/tests/test_orders.py", startLine: 1, endLine: 6 }],
          },
        ],
        tests: [
          {
            id: "py_orders",
            text: "Run pytest suite for api service.",
            status: "observed",
            evidence: [
              { path: "services/api/tests/test_orders.py", startLine: 1, endLine: 6 },
              { path: "services/api/src/pkg/test_auth.py", startLine: 1, endLine: 2 },
            ],
            cwd: ".",
            command: "pytest services/api",
            riskLevel: "safe",
            sideEffects: ["none"],
            requiresConfirmation: false,
            resultCheck: {
              kind: "pytest-junit",
              minimumPassed: 3,
              expectedTests: [
                { path: "services/api/tests/test_orders.py", fullName: "test_valid" },
                { path: "services/api/tests/test_orders.py", fullName: "TestCheckout test_total[usd]" },
                { path: "services/api/src/pkg/test_auth.py", fullName: "test_login" },
              ],
            },
          },
        ],
        criteria: [
          {
            text: "Checkout and auth tests pass.",
            status: "observed",
            evidence: [{ path: "services/api/tests/test_orders.py", startLine: 2, endLine: 6 }],
            verification: { kind: "tests", ids: ["py_orders"] },
          },
        ],
        blockers: [],
      },
      components: [
        {
          id: "api",
          name: "API",
          text: "Python API package.",
          status: "observed",
          evidence: [{ path: "services/api/pyproject.toml", startLine: 1, endLine: 2 }],
        },
      ],
      connections: [],
      flow: {
        name: "Checkout flow",
        steps: [
          {
            from: "api",
            to: "api",
            text: "Validates checkout.",
            status: "observed",
            evidence: [{ path: "services/api/tests/test_orders.py", startLine: 5, endLine: 6 }],
          },
        ],
      },
      rules: [],
      openQuestions: [],
    });

    const outMd = join(root, "ONBOARDING.md");
    const report = renderReport(root, inventory, pyBrief, outMd, { strict: true });
    expect(report).toContain('--junitxml="$test_report"');
    expect(verifyFinalReport(root, inventory, pyBrief, outMd, report, { strict: true })).toBeUndefined();

    // Strict mode rejects missing expectedTests on pytest-junit.
    const noExpected = structuredClone(pyBrief);
    delete (noExpected.firstTask!.tests[0].resultCheck as { expectedTests?: unknown }).expectedTests;
    expect(() => renderReport(root, inventory, noExpected, outMd, { strict: true }))
      .toThrow(/Strict mode requires expectedTests for first-task test "py_orders" \(pytest-junit\)/);

    const guardMatch = report.match(
      /node --input-type=commonjs - "\$test_report" (\d+) ('[^']*'|[^\n]+) <<'CHECK_TEST_RESULTS'\n([\s\S]*?)\nCHECK_TEST_RESULTS/,
    );
    expect(guardMatch).not.toBeNull();
    const minPassed = guardMatch![1];
    const expectedJson = guardMatch![2].startsWith("'")
      ? guardMatch![2].slice(1, -1).replaceAll("'\\''", "'")
      : guardMatch![2];
    const validatorScript = guardMatch![3];

    const scratchDir = mkdtempSync(join(tmpdir(), "pytest-xml-scratch-"));
    tempPaths.push(scratchDir);
    const runPytestValidator = (xmlBody: string) => {
      const xmlFile = join(scratchDir, `pytest-${Math.random().toString(16).slice(2)}.xml`);
      writeFileSync(xmlFile, xmlBody);
      return spawnSync(
        process.execPath,
        ["--input-type=commonjs", "-", xmlFile, minPassed, expectedJson],
        { cwd: root, input: validatorScript, encoding: "utf8" },
      );
    };

    // 1. Valid xunit1 output (no `file` attribute, subproject classname resolution + src. stripped pkg.test_auth) + harmless skipped extra case
    const validXml = runPytestValidator([
      '<?xml version="1.0" encoding="utf-8"?>',
      '<testsuites name="pytest tests">',
      '  <testsuite name="pytest" errors="0" failures="0" skipped="1" tests="4" time="0.05">',
      '    <testcase classname="tests.test_orders" name="test_valid" time="0.01" />',
      '    <testcase classname="tests.test_orders.TestCheckout" name="test_total[usd]" time="0.01" />',
      '    <testcase classname="pkg.test_auth" name="test_login" time="0.01" />',
      '    <testcase classname="tests.test_orders" name="test_optional" time="0.00"><skipped type="pytest.skip" message="optional"/></testcase>',
      "  </testsuite>",
      "</testsuites>",
    ].join("\n"));
    expect(validXml.status, validXml.stderr).toBe(0);
    expect(validXml.stdout).toContain("Verified 3 passing tests.");

    // 2. Standalone <testsuite> root (without <testsuites>) with explicit file attribute also passes
    const suiteOnlyXml = runPytestValidator([
      '<?xml version="1.0" encoding="utf-8"?>',
      '<testsuite name="pytest" errors="0" failures="0" skipped="0" tests="3">',
      '  <testcase classname="services.api.tests.test_orders" file="services/api/tests/test_orders.py" name="test_valid" />',
      '  <testcase classname="services.api.tests.test_orders.TestCheckout" file="services/api/tests/test_orders.py" name="test_total[usd]" />',
      '  <testcase classname="services.api.src.pkg.test_auth" file="services/api/src/pkg/test_auth.py" name="test_login" />',
      "</testsuite>",
    ].join("\n"));
    expect(suiteOnlyXml.status, suiteOnlyXml.stderr).toBe(0);

    // 3. Expected test marked skipped must fail even when total tests exist
    const skippedExpected = runPytestValidator([
      '<testsuites><testsuite name="pytest" errors="0" failures="0" skipped="1" tests="4">',
      '  <testcase classname="tests.test_orders" name="test_valid"><skipped message="skip"/></testcase>',
      '  <testcase classname="tests.test_orders.TestCheckout" name="test_total[usd]" />',
      '  <testcase classname="pkg.test_auth" name="test_login" />',
      '  <testcase classname="tests.test_orders" name="test_extra" />',
      "</testsuite></testsuites>",
    ].join("\n"));
    expect(skippedExpected.status).toBe(1);

    // 4. Collection/setup <error> rejects the run
    const collectionError = runPytestValidator([
      '<testsuites><testsuite name="pytest" errors="1" failures="0" tests="3">',
      '  <testcase classname="tests.test_orders" name="test_valid" />',
      '  <testcase classname="tests.test_orders.TestCheckout" name="test_total[usd]" />',
      '  <testcase classname="pkg.test_auth" name="test_login" />',
      '  <testcase classname="tests.test_broken" name="test_import"><error message="ImportError">boom</error></testcase>',
      "</testsuite></testsuites>",
    ].join("\n"));
    expect(collectionError.status).toBe(1);

    // 5. Wrong module classname rejects expected test even when function name matches
    const wrongModule = runPytestValidator([
      '<testsuites><testsuite name="pytest" errors="0" failures="0" tests="3">',
      '  <testcase classname="other.test_orders" name="test_valid" />',
      '  <testcase classname="tests.test_orders.TestCheckout" name="test_total[usd]" />',
      '  <testcase classname="pkg.test_auth" name="test_login" />',
      "</testsuite></testsuites>",
    ].join("\n"));
    expect(wrongModule.status).toBe(1);
  });

  it("renders and validates go-test-json NDJSON guards across package hints, leaf subtest counting, skips, and exit codes", () => {
    const root = mkdtempSync(join(tmpdir(), "go-test-json-guard-"));
    tempPaths.push(root);
    const write = (rel: string, content: string) => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };

    write("go.mod", "module github.com/acme/orders\n\ngo 1.23\n");
    write("internal/orders/orders.go", "package orders\nfunc Create() bool { return true }\n");
    write("internal/orders/orders_test.go", [
      "package orders",
      'import "testing"',
      "func TestCreateOrder(t *testing.T) {",
      '    t.Run("valid", func(t *testing.T) {})',
      '    t.Run("skipped", func(t *testing.T) { t.Skip("wip") })',
      "}",
      "func TestList(t *testing.T) {}",
    ].join("\n"));

    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    git("init", "-b", "main");
    git("add", ".");
    git("-c", "user.name=F", "-c", "user.email=f@t", "-c", "commit.gpgsign=false", "commit", "-m", "go guard init");

    const inventory = collectEvidence(root);
    const goBrief = briefSchema.parse({
      formatVersion: 3,
      title: "Go Test Guard Fixture",
      locale: "en",
      overview: {
        text: "Orders package verified by go test -json.",
        status: "observed",
        evidence: [{ path: "go.mod", startLine: 1, endLine: 3 }],
      },
      stack: [
        {
          text: "Go 1.23 module.",
          status: "observed",
          evidence: [{ path: "go.mod", startLine: 1, endLine: 3 }],
        },
      ],
      localSetup: {
        prerequisites: [],
        steps: [
          {
            text: "Check go version.",
            status: "observed",
            evidence: [{ path: "go.mod", startLine: 1, endLine: 3 }],
            cwd: ".",
            command: "go version",
            riskLevel: "safe",
            sideEffects: ["none"],
            requiresConfirmation: false,
          },
        ],
        blockers: [],
      },
      firstTask: {
        title: "Verify orders Go tests",
        goal: "Run go test -json guard cleanly.",
        files: [
          {
            text: "Orders test file.",
            status: "observed",
            evidence: [{ path: "internal/orders/orders_test.go", startLine: 3, endLine: 7 }],
          },
        ],
        tests: [
          {
            id: "go_orders",
            text: "Run orders Go test suite.",
            status: "observed",
            evidence: [{ path: "internal/orders/orders_test.go", startLine: 3, endLine: 7 }],
            cwd: ".",
            command: "go test ./internal/orders",
            riskLevel: "safe",
            sideEffects: ["none"],
            requiresConfirmation: false,
            resultCheck: {
              kind: "go-test-json",
              minimumPassed: 2,
              expectedTests: [
                { path: "internal/orders/orders_test.go", fullName: "TestCreateOrder/valid" },
                { path: "internal/orders/orders_test.go", fullName: "TestList" },
              ],
            },
          },
        ],
        criteria: [
          {
            text: "CreateOrder/valid and List pass.",
            status: "observed",
            evidence: [{ path: "internal/orders/orders_test.go", startLine: 3, endLine: 7 }],
            verification: { kind: "tests", ids: ["go_orders"] },
          },
        ],
        blockers: [],
      },
      components: [
        {
          id: "orders",
          name: "Orders",
          text: "Orders package.",
          status: "observed",
          evidence: [{ path: "internal/orders/orders.go", startLine: 1, endLine: 2 }],
        },
      ],
      connections: [],
      flow: {
        name: "Order flow",
        steps: [
          {
            from: "orders",
            to: "orders",
            text: "Creates order.",
            status: "observed",
            evidence: [{ path: "internal/orders/orders.go", startLine: 2, endLine: 2 }],
          },
        ],
      },
      rules: [],
      openQuestions: [],
    });

    const outMd = join(root, "ONBOARDING.md");
    const report = renderReport(root, inventory, goBrief, outMd, { strict: true });
    expect(report).toContain('go test ./internal/orders -json > "$test_report" || go_status=$?');
    expect(verifyFinalReport(root, inventory, goBrief, outMd, report, { strict: true })).toBeUndefined();

    // Strict mode rejects missing expectedTests on go-test-json.
    const noExpected = structuredClone(goBrief);
    delete (noExpected.firstTask!.tests[0].resultCheck as { expectedTests?: unknown }).expectedTests;
    expect(() => renderReport(root, inventory, noExpected, outMd, { strict: true }))
      .toThrow(/Strict mode requires expectedTests for first-task test "go_orders" \(go-test-json\)/);

    const guardMatch = report.match(
      /node --input-type=commonjs - "\$test_report" (\d+) "\$go_status" ('[^']*'|[^\n]+) <<'CHECK_TEST_RESULTS'\n([\s\S]*?)\nCHECK_TEST_RESULTS/,
    );
    expect(guardMatch).not.toBeNull();
    const minPassed = guardMatch![1];
    const expectedJson = guardMatch![2].startsWith("'")
      ? guardMatch![2].slice(1, -1).replaceAll("'\\''", "'")
      : guardMatch![2];
    const validatorScript = guardMatch![3];
    expect(JSON.parse(expectedJson)[0].pkgHint).toBe("github.com/acme/orders/internal/orders");

    const scratchDir = mkdtempSync(join(tmpdir(), "go-jsonl-scratch-"));
    tempPaths.push(scratchDir);
    const runGoValidator = (events: Array<Record<string, unknown>>, exitStatus = 0) => {
      const jsonFile = join(scratchDir, `go-${Math.random().toString(16).slice(2)}.jsonl`);
      writeFileSync(jsonFile, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
      return spawnSync(
        process.execPath,
        ["--input-type=commonjs", "-", jsonFile, minPassed, String(exitStatus), expectedJson],
        { cwd: root, input: validatorScript, encoding: "utf8" },
      );
    };

    const pkg = "github.com/acme/orders/internal/orders";

    // 1. Valid NDJSON with parent suite + 2 passing leaf tests + 1 unrelated skipped subtest => leaf count is strictly 2!
    const validRun = runGoValidator([
      { Action: "start", Package: pkg },
      { Action: "run", Package: pkg, Test: "TestCreateOrder" },
      { Action: "run", Package: pkg, Test: "TestCreateOrder/valid" },
      { Action: "pass", Package: pkg, Test: "TestCreateOrder/valid" },
      { Action: "pass", Package: pkg, Test: "TestCreateOrder" },
      { Action: "run", Package: pkg, Test: "TestList" },
      { Action: "pass", Package: pkg, Test: "TestList" },
      { Action: "run", Package: pkg, Test: "TestExtra" },
      { Action: "skip", Package: pkg, Test: "TestExtra" },
      { Action: "pass", Package: pkg },
    ]);
    expect(validRun.status, validRun.stderr).toBe(0);
    expect(validRun.stdout).toContain("Verified 2 passing tests.");

    // 2. Rejects when expected subtest was skipped
    const skippedRun = runGoValidator([
      { Action: "pass", Package: pkg, Test: "TestCreateOrder/valid" },
      { Action: "pass", Package: pkg, Test: "TestCreateOrder" },
      { Action: "skip", Package: pkg, Test: "TestList" },
      { Action: "pass", Package: pkg, Test: "TestOther" },
      { Action: "pass", Package: pkg },
    ]);
    expect(skippedRun.status).toBe(1);

    // 3. Rejects wrong Go package even if Test names match
    const wrongPkg = runGoValidator([
      { Action: "pass", Package: "github.com/acme/orders/internal/other", Test: "TestCreateOrder/valid" },
      { Action: "pass", Package: "github.com/acme/orders/internal/other", Test: "TestList" },
      { Action: "pass", Package: "github.com/acme/orders/internal/other" },
    ]);
    expect(wrongPkg.status).toBe(1);

    // 4. Rejects non-zero `go test` exit status even when matching tests emitted pass
    const nonzeroExit = runGoValidator([
      { Action: "output", Package: pkg, Output: "FAIL\tgithub.com/acme/orders/internal/broken [build failed]\n" },
      { Action: "pass", Package: pkg, Test: "TestCreateOrder/valid" },
      { Action: "pass", Package: pkg, Test: "TestList" },
    ], 1);
    expect(nonzeroExit.status).toBe(1);

    // 5. Rejects parent expectation when a subtest under that parent was skipped (Go emits pass for parent anyway)
    const parentBrief = structuredClone(goBrief);
    parentBrief.firstTask!.tests[0].resultCheck = {
      kind: "go-test-json",
      minimumPassed: 1,
      expectedTests: [{ path: "internal/orders/orders_test.go", fullName: "TestCreateOrder" }],
    };
    const parentMd = join(scratchDir, "PARENT_ONBOARDING.md");
    const parentReport = renderReport(root, inventory, parentBrief, parentMd, { strict: true });
    const parentMatch = parentReport.match(
      /node --input-type=commonjs - "\$test_report" (\d+) "\$go_status" ('[^']*'|[^\n]+) <<'CHECK_TEST_RESULTS'\n([\s\S]*?)\nCHECK_TEST_RESULTS/,
    )!;
    const parentExpectedJson = parentMatch[2].startsWith("'")
      ? parentMatch[2].slice(1, -1).replaceAll("'\\''", "'")
      : parentMatch[2];
    const parentValidator = parentMatch[3];
    const parentFile = join(scratchDir, "parent-skip.jsonl");
    writeFileSync(parentFile, [
      { Action: "pass", Package: pkg, Test: "TestCreateOrder/valid" },
      { Action: "skip", Package: pkg, Test: "TestCreateOrder/skipped" },
      { Action: "pass", Package: pkg, Test: "TestCreateOrder" },
      { Action: "pass", Package: pkg },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    const parentSkipRun = spawnSync(
      process.execPath,
      ["--input-type=commonjs", "-", parentFile, parentMatch[1], "0", parentExpectedJson],
      { cwd: root, input: parentValidator, encoding: "utf8" },
    );
    expect(parentSkipRun.status).toBe(1);
  });
});
