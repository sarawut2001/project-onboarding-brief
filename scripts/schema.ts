import { z } from "zod";

const path = z.string().refine((value) =>
  value.split("/").every((part) => part && part !== "." && part !== "..") &&
  !/[\\\u0000-\u001f]/.test(value), "Expected a repository-relative path");
const line = z.number().int().positive();
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const text = z.string().trim().min(1);
const label = text.refine((value) => !/[\r\n]/.test(value), "Expected a single line");

export const citation = z.object({
  path,
  startLine: line,
  endLine: line,
}).refine((ref) => ref.startLine <= ref.endLine, "Invalid line range");

export const snapshotSchema = z.object({
  branch: z.string().nullable(),
  commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).nullable(),
  scope: z.union([z.literal("."), path]),
  dirty: z.boolean(),
});

export const evidenceSchema = z.object({
  version: z.literal(1),
  snapshot: snapshotSchema,
  files: z.array(z.object({
    path,
    kind: z.enum(["source", "test", "manifest", "config", "docs", "schema",
      "template", "fixture", "script"]),
    sha256: hash,
    lineCount: z.number().int().nonnegative(),
  })),
  imports: z.array(z.object({
    source: citation,
    specifier: text,
    target: path.nullable(),
    typeOnly: z.boolean(),
  })),
  declarations: z.array(z.object({
    source: citation,
    name: text,
    kind: z.enum(["function", "class", "interface", "type"]),
  })),
  skipped: z.array(z.object({ path, reason: text })),
});

const claim = z.object({
  text: label,
  status: z.enum(["observed", "inferred"]),
  evidence: z.array(citation).min(1),
});
const componentId = z.string().regex(/^[a-z][a-z0-9_]*$/);
const connection = claim.extend({ from: componentId, to: componentId });
const command = claim.extend({ cwd: label, command: label });
const firstTaskCriterion = claim.extend({
  verification: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("tests"), ids: z.array(componentId).min(1) }),
    z.object({ kind: z.literal("missing"), reason: label }),
  ]),
});
const feature = z.object({
  name: label,
  code: claim,
  tests: claim.extend({ status: z.literal("observed") }).optional(),
});

export const briefSchema = z.object({
  formatVersion: z.literal(2).optional(),
  title: label,
  locale: z.enum(["en", "th"]).optional(),
  overview: claim,
  stack: z.array(claim).min(1),
  localSetup: z.object({
    prerequisites: z.array(claim),
    steps: z.array(command),
    verification: command.optional(),
    blockers: z.array(label).default([]),
  }).optional(),
  firstTask: z.object({
    title: label,
    goal: label,
    files: z.array(claim).min(1),
    tests: z.array(command.extend({ id: componentId.optional() })),
    criteria: z.array(firstTaskCriterion).default([]),
    blockers: z.array(label).default([]),
  }).optional(),
  components: z.array(claim.extend({ id: componentId, name: label })).min(1),
  connections: z.array(connection),
  flow: z.object({
    name: label,
    steps: z.array(connection).min(1),
    failure: claim.optional(),
  }),
  rules: z.array(claim),
  features: z.array(feature).default([]),
  firstReads: z.array(claim).default([]),
  openQuestions: z.array(label),
}).superRefine((brief, ctx) => {
  const ids = new Set(brief.components.map(({ id }) => id));
  if (ids.size !== brief.components.length) {
    ctx.addIssue({ code: "custom", path: ["components"], message: "Component IDs must be unique" });
  }
  const collections = [
    { entries: brief.connections, path: ["connections"] },
    { entries: brief.flow.steps, path: ["flow", "steps"] },
  ];
  for (const collection of collections) {
    for (const [index, { from, to }] of collection.entries.entries()) {
      if (!ids.has(from) || !ids.has(to)) {
        ctx.addIssue({
          code: "custom",
          path: [...collection.path, index],
          message: "Unknown component ID",
        });
      }
    }
  }

  if (brief.formatVersion === 2) {
    if (!brief.localSetup) {
      ctx.addIssue({ code: "custom", path: ["localSetup"], message: "Version 2 requires local setup" });
    } else if (!brief.localSetup.steps.length && !brief.localSetup.blockers.length) {
      ctx.addIssue({
        code: "custom", path: ["localSetup", "blockers"],
        message: "Explain what is missing when no startup commands are known",
      });
    }
    if (!brief.firstTask?.criteria.length) {
      ctx.addIssue({
        code: "custom", path: ["firstTask", "criteria"], message: "Version 2 requires first-task acceptance criteria",
      });
    }
  }
  if (!brief.firstTask) return;

  const testIds = new Set<string>();
  for (const [index, test] of brief.firstTask.tests.entries()) {
    const path = ["firstTask", "tests", index, "id"];
    if (test.id === undefined) {
      if (brief.formatVersion === 2) ctx.addIssue({ code: "custom", path, message: "Version 2 requires a test ID" });
      continue;
    }
    if (testIds.has(test.id)) {
      ctx.addIssue({ code: "custom", path, message: "Test IDs must be unique" });
    }
    testIds.add(test.id);
  }
  for (const [index, criterion] of brief.firstTask.criteria.entries()) {
    if (criterion.verification.kind !== "tests") continue;
    for (const [testIndex, id] of criterion.verification.ids.entries()) {
      if (!testIds.has(id)) {
        ctx.addIssue({
          code: "custom", path: ["firstTask", "criteria", index, "verification", "ids", testIndex],
          message: `Unknown first-task test ID: ${id}`,
        });
      }
    }
  }
});

export type Citation = z.infer<typeof citation>;
export type Evidence = z.infer<typeof evidenceSchema>;
export type Brief = z.infer<typeof briefSchema>;
