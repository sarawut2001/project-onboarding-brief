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

export const packageManagerName = z.enum(["npm", "pnpm", "yarn", "bun", "pip", "uv", "poetry", "pipenv", "go"]);
export const workspaceRole = z.enum([
  "single-package",
  "workspace-root",
  "workspace-member",
  "root",
  "standalone-subproject",
]);
export const discoveredPackageSchema = z.object({
  path,
  directory: z.union([z.literal("."), path]),
  name: text.nullable(),
  packageManagerField: text.nullable(),
  detectedManagers: z.array(packageManagerName),
  lockfiles: z.array(path),
  workspaceRole,
  hasWorkspaces: z.boolean(),
  scriptNames: z.array(text),
  scripts: z.record(text, z.string()).optional(),
  frameworks: z.array(text),
  ecosystem: z.enum(["node", "python", "go"]).optional(),
});

export const proxyBoundarySchema = z.object({
  source: citation,
  framework: z.enum(["angular-proxy", "next-rewrite", "vite-proxy"]),
  sourcePath: text,
  destination: text,
});

export const appPrefixSchema = z.object({
  source: citation,
  framework: z.enum([
    "nestjs",
    "elysia",
    "express",
    "fastify",
    "hono",
    "fastapi",
    "flask",
    "django",
    "net-http",
    "gin",
    "echo",
    "fiber",
    "chi",
  ]),
  directory: z.union([z.literal("."), path]),
  globalPrefix: text.nullable(),
  versionType: z.enum(["URI", "HEADER", "MEDIA_TYPE", "CUSTOM"]).nullable(),
  defaultVersion: text.nullable(),
});

export const routeBoundarySchema = z.object({
  source: citation,
  framework: z.enum([
    "nestjs",
    "elysia",
    "express",
    "fastify",
    "hono",
    "next-app-router",
    "fastapi",
    "flask",
    "django",
    "net-http",
    "gin",
    "echo",
    "fiber",
    "chi",
  ]),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD", "ALL"]),
  localPath: text,
  mountPrefix: text.nullable(),
  fullPathHint: text.nullable(),
});

export const clientBaseUrlSchema = z.object({
  source: citation,
  clientName: text,
  baseUrl: text,
});

export const clientRequestSchema = z.object({
  source: citation,
  client: text,
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD", "REQUEST"]),
  rawPath: text,
  baseUrlHint: text.nullable(),
  resolvedPathHint: text.nullable(),
});

export const httpBoundariesSchema = z.object({
  proxies: z.array(proxyBoundarySchema),
  appPrefixes: z.array(appPrefixSchema),
  routes: z.array(routeBoundarySchema),
  clientBaseUrls: z.array(clientBaseUrlSchema),
  clientRequests: z.array(clientRequestSchema),
});

export const evidenceSchema = z.object({
  version: z.literal(1),
  snapshot: snapshotSchema,
  packageManagers: z.array(packageManagerName).optional(),
  packages: z.array(discoveredPackageSchema).optional(),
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
  httpBoundaries: httpBoundariesSchema.optional(),
  skipped: z.array(z.object({ path, reason: text })),
});

const claim = z.object({
  text: label,
  status: z.enum(["observed", "inferred"]),
  evidence: z.array(citation).min(1),
});
export const commandRiskLevel = z.enum(["safe", "caution", "destructive"]);
export const commandSideEffect = z.enum([
  "none",
  "installs-deps",
  "starts-service",
  "writes-files",
  "db-mutation",
  "resets-data",
  "external-deploy",
]);
const highImpactSideEffects = new Set<z.infer<typeof commandSideEffect>>([
  "db-mutation",
  "resets-data",
  "external-deploy",
]);

const componentId = z.string().regex(/^[a-z][a-z0-9_]*$/);
const connection = claim.extend({ from: componentId, to: componentId });
const command = claim.extend({
  cwd: label,
  command: label,
  riskLevel: commandRiskLevel.optional(),
  sideEffects: z.array(commandSideEffect).min(1).optional(),
  requiresConfirmation: z.boolean().optional(),
  safetyNote: label.optional(),
});
const startupRequirementDetails = claim.extend({ askTeam: label.optional() });
const startupFilePath = path.refine((value) => !/^[a-z]:/i.test(value), "Expected a path relative to the Git root");
const startupRequirement = z.discriminatedUnion("kind", [
  startupRequirementDetails.extend({
    kind: z.literal("file"),
    path: startupFilePath,
  }),
  startupRequirementDetails.extend({ kind: z.literal("service") }),
  startupRequirementDetails.extend({ kind: z.literal("configuration") }),
]);
const startupCommand = command.extend({ requirements: z.array(startupRequirement).optional() });
const expectedTests = z.array(z.object({
  path,
  fullName: z.string().refine((name) => name.trim().length > 0, "Expected the full test name"),
})).min(1).optional();
const firstTaskTest = command.extend({
  command: z.union([
    label,
    z.object({
      kind: z.literal("npm-script"),
      name: z.string().regex(/^[a-z\d][\w.:-]*$/i),
      args: z.array(z.string().refine((arg) => !/[\u0000-\u001f\u007f]/.test(arg), "Expected a shell argument")).default([]),
    }),
  ]),
  id: componentId.optional(),
  resultCheck: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("jest-json"), minimumPassed: line.default(1), expectedTests }),
    z.object({ kind: z.literal("vitest-json"), minimumPassed: line.default(1), expectedTests }),
    z.object({ kind: z.literal("bun-junit"), minimumPassed: line.default(1), expectedTests }),
    z.object({ kind: z.literal("node-test"), minimumPassed: line.default(1), expectedTests }),
    z.object({ kind: z.literal("pytest-junit"), minimumPassed: line.default(1), expectedTests }),
    z.object({ kind: z.literal("go-test-json"), minimumPassed: line.default(1), expectedTests }),
    z.object({ kind: z.literal("summary"), expected: label }),
  ]).optional(),
});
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
  formatVersion: z.union([z.literal(2), z.literal(3)]).optional(),
  title: label,
  locale: z.enum(["en", "th"]).optional(),
  overview: claim,
  stack: z.array(claim).min(1),
  localSetup: z.object({
    prerequisites: z.array(claim),
    steps: z.array(startupCommand.extend({ creates: z.array(startupFilePath).optional() })),
    verification: startupCommand.optional(),
    blockers: z.array(label).default([]),
  }).optional(),
  firstTask: z.object({
    title: label,
    goal: label,
    files: z.array(claim).min(1),
    tests: z.array(firstTaskTest),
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
  const checkCommandSafety = (
    entry: {
      riskLevel?: CommandRiskLevel;
      sideEffects?: CommandSideEffect[];
      requiresConfirmation?: boolean;
    },
    basePath: Array<string | number>,
  ) => {
    const effects = entry.sideEffects;
    if (effects) {
      if (new Set(effects).size !== effects.length) {
        ctx.addIssue({
          code: "custom",
          path: [...basePath, "sideEffects"],
          message: "Command sideEffects must be unique",
        });
      }
      if (effects.includes("none") && effects.length > 1) {
        ctx.addIssue({
          code: "custom",
          path: [...basePath, "sideEffects"],
          message: "Command sideEffects cannot combine none with other side effects",
        });
      }
      if (entry.riskLevel === "safe" && effects.some((effect) => effect !== "none")) {
        ctx.addIssue({
          code: "custom",
          path: [...basePath, "sideEffects"],
          message: "Safe commands cannot declare mutating or stateful side effects",
        });
      }
      if (entry.riskLevel === "destructive" && effects.includes("none")) {
        ctx.addIssue({
          code: "custom",
          path: [...basePath, "sideEffects"],
          message: "Destructive commands cannot declare none in sideEffects",
        });
      }
    }
    if (entry.requiresConfirmation === false) {
      if (entry.riskLevel === "destructive") {
        ctx.addIssue({
          code: "custom",
          path: [...basePath, "requiresConfirmation"],
          message: "Destructive commands cannot set requiresConfirmation to false",
        });
      } else if (effects?.some((effect) => highImpactSideEffects.has(effect))) {
        ctx.addIssue({
          code: "custom",
          path: [...basePath, "requiresConfirmation"],
          message: "High-impact side effects cannot set requiresConfirmation to false",
        });
      }
    }
  };

  if (brief.localSetup) {
    for (const [index, step] of brief.localSetup.steps.entries()) {
      checkCommandSafety(step, ["localSetup", "steps", index]);
    }
    if (brief.localSetup.verification) {
      checkCommandSafety(brief.localSetup.verification, ["localSetup", "verification"]);
    }
  }
  for (const [index, test] of brief.firstTask?.tests.entries() ?? []) {
    checkCommandSafety(test, ["firstTask", "tests", index]);
  }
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

  if (brief.formatVersion !== undefined) {
    if (!brief.localSetup) {
      ctx.addIssue({ code: "custom", path: ["localSetup"], message: `Version ${brief.formatVersion} requires local setup` });
    } else if (!brief.localSetup.steps.length && !brief.localSetup.blockers.length) {
      ctx.addIssue({
        code: "custom", path: ["localSetup", "blockers"],
        message: "Explain what is missing when no startup commands are known",
      });
    }
    if (!brief.firstTask?.criteria.length) {
      ctx.addIssue({
        code: "custom", path: ["firstTask", "criteria"],
        message: `Version ${brief.formatVersion} requires first-task acceptance criteria`,
      });
    }
  }
  if (!brief.firstTask) return;

  const testIds = new Set<string>();
  for (const [index, test] of brief.firstTask.tests.entries()) {
    const path = ["firstTask", "tests", index, "id"];
    if (brief.formatVersion === 3 && test.resultCheck === undefined) {
      ctx.addIssue({
        code: "custom", path: ["firstTask", "tests", index, "resultCheck"],
        message: "Version 3 requires a result check for each existing test command",
      });
    }
    if (test.id === undefined) {
      if (brief.formatVersion !== undefined) {
        ctx.addIssue({ code: "custom", path, message: `Version ${brief.formatVersion} requires a test ID` });
      }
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

export const citationDriftStatus = z.enum(["fresh", "shifted", "stale"]);

export const citationDriftSchema = z.object({
  claimPath: text,
  status: citationDriftStatus,
  original: citation,
  resolved: citation.nullable(),
  reason: text,
  evidenceOutdated: z.boolean(),
});

export const commandDriftSchema = z.object({
  claimPath: text,
  command: label,
  cwd: label,
  status: z.enum(["fresh", "stale"]),
  reasons: z.array(text),
});

export const structuralDriftSchema = z.object({
  addedFiles: z.array(path),
  removedFiles: z.array(path),
  modifiedFiles: z.array(path),
  renamedFiles: z.array(z.object({ from: path, to: path })),
  newTestFiles: z.array(path),
  changedManifests: z.array(path),
  changedConfigs: z.array(path),
});

export const markdownLinkDriftSchema = z.object({
  section: text,
  label: text,
  rawTarget: text,
  path: path.nullable(),
  startLine: line,
  endLine: line,
  status: citationDriftStatus,
  resolved: citation.nullable().optional(),
  reason: text,
});

export const packageDeltaSchema = z.object({
  path,
  addedScripts: z.array(text),
  removedScripts: z.array(text),
  changedScripts: z.array(z.object({
    name: text,
    before: z.string(),
    after: z.string(),
  })).default([]),
  addedFrameworks: z.array(text),
  removedFrameworks: z.array(text),
  managersChanged: z.boolean(),
});

export const routeKeySchema = z.object({
  framework: routeBoundarySchema.shape.framework,
  method: routeBoundarySchema.shape.method,
  path: text,
  source: citation,
});

export const proxyKeySchema = z.object({
  framework: proxyBoundarySchema.shape.framework,
  sourcePath: text,
  destination: text,
  source: citation,
});

export const evidenceDiffSchema = z.object({
  comparablePackages: z.boolean(),
  comparableBoundaries: z.boolean(),
  addedPackages: z.array(path),
  removedPackages: z.array(path),
  changedPackages: z.array(packageDeltaSchema),
  addedProxies: z.array(proxyKeySchema),
  removedProxies: z.array(proxyKeySchema),
  addedPrefixes: z.array(appPrefixSchema),
  removedPrefixes: z.array(appPrefixSchema),
  addedRoutes: z.array(routeKeySchema),
  removedRoutes: z.array(routeKeySchema),
  addedClientBaseUrls: z.array(clientBaseUrlSchema),
  removedClientBaseUrls: z.array(clientBaseUrlSchema),
  addedDeclarations: z.array(z.object({
    path,
    name: text,
    kind: z.enum(["function", "class", "interface", "type"]),
    source: citation,
  })),
  removedDeclarations: z.array(z.object({
    path,
    name: text,
    kind: z.enum(["function", "class", "interface", "type"]),
    source: citation,
  })),
});

export const freshnessReportSchema = z.object({
  mode: z.enum(["brief", "markdown"]),
  overallStatus: citationDriftStatus,
  baselineSnapshot: snapshotSchema,
  currentSnapshot: snapshotSchema,
  summary: z.object({
    freshCitations: z.number().int().nonnegative(),
    shiftedCitations: z.number().int().nonnegative(),
    staleCitations: z.number().int().nonnegative(),
    staleCommands: z.number().int().nonnegative(),
    structuralChanges: z.number().int().nonnegative(),
  }),
  citations: z.array(citationDriftSchema),
  commands: z.array(commandDriftSchema),
  structuralDrift: structuralDriftSchema,
  evidenceDiff: evidenceDiffSchema.optional(),
  markdownLinks: z.array(markdownLinkDriftSchema).optional(),
  markdownHeaderStale: z.boolean().optional(),
  notices: z.array(text),
});

export type Citation = z.infer<typeof citation>;
export type PackageManagerName = z.infer<typeof packageManagerName>;
export type DiscoveredPackage = z.infer<typeof discoveredPackageSchema>;
export type HttpBoundaries = z.infer<typeof httpBoundariesSchema>;
export type CommandRiskLevel = z.infer<typeof commandRiskLevel>;
export type CommandSideEffect = z.infer<typeof commandSideEffect>;
export type Evidence = z.infer<typeof evidenceSchema>;
export type Brief = z.infer<typeof briefSchema>;
export type CitationDriftStatus = z.infer<typeof citationDriftStatus>;
export type CitationDrift = z.infer<typeof citationDriftSchema>;
export type CommandDrift = z.infer<typeof commandDriftSchema>;
export type StructuralDrift = z.infer<typeof structuralDriftSchema>;
export type EvidenceDiff = z.infer<typeof evidenceDiffSchema>;
export type MarkdownLinkDrift = z.infer<typeof markdownLinkDriftSchema>;
export type FreshnessReport = z.infer<typeof freshnessReportSchema>;
