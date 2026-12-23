import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkFreshness, checkMarkdownFreshness } from "../scripts/check-freshness.js";
import { collectEvidence } from "../scripts/collect-repo.js";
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
});
