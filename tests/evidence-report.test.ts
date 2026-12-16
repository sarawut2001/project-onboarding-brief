import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { collectEvidence } from "../scripts/collect-repo.js";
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
});
