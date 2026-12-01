import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectEvidence } from "../scripts/collect-repo.js";
import { renderReport } from "../scripts/render-report.js";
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

  it("requires verifiable first-task criteria in new briefs and accepts legacy inputs", () => {
    expect(() => briefSchema.parse({ ...exampleBrief, localSetup: undefined })).toThrow("Version 2 requires local setup");
    expect(() => briefSchema.parse({ ...exampleBrief, firstTask: undefined })).toThrow("Version 2 requires first-task acceptance criteria");
    expect(() => briefSchema.parse({ ...exampleBrief, formatVersion: undefined, localSetup: undefined, firstTask: undefined })).not.toThrow();

    const brief = structuredClone(exampleBrief);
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
