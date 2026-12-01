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
const feature = z.object({
  name: label,
  code: claim,
  tests: claim.extend({ status: z.literal("observed") }).optional(),
});

export const briefSchema = z.object({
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
    tests: z.array(command),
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
});

export type Citation = z.infer<typeof citation>;
export type Evidence = z.infer<typeof evidenceSchema>;
export type Brief = z.infer<typeof briefSchema>;
