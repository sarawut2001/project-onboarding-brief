import { relative, resolve, sep } from "node:path";
import { readEvidenceFile } from "./repository.js";
import type { CommandRiskLevel, CommandSideEffect } from "./schema.js";

export interface CommandSafetyDeclaration {
  riskLevel?: CommandRiskLevel;
  sideEffects?: CommandSideEffect[];
  requiresConfirmation?: boolean;
  safetyNote?: string;
}

export interface CommandSafetyAssessment {
  detectedRiskLevel: CommandRiskLevel;
  detectedSideEffects: CommandSideEffect[];
  requiresSafetyTagInStrict: boolean;
  reasons: string[];
}

interface SafetyPatternRule {
  pattern: RegExp;
  riskLevel: CommandRiskLevel;
  sideEffect: CommandSideEffect;
  strictRequired: boolean;
  reason: string;
}

const HIGH_IMPACT_EFFECTS = new Set<CommandSideEffect>([
  "db-mutation",
  "resets-data",
  "external-deploy",
]);

const RISK_RANK: Record<CommandRiskLevel, number> = {
  safe: 0,
  caution: 1,
  destructive: 2,
};

const SAFETY_RULES: readonly SafetyPatternRule[] = [
  {
    pattern: /(?:^|[;&|\s])rm\s+(?:-[a-zA-Z]*(?:r[a-zA-Z]*f|f[a-zA-Z]*r)|--recursive\b[^\n]*--force\b|--force\b[^\n]*--recursive\b)/i,
    riskLevel: "destructive",
    sideEffect: "resets-data",
    strictRequired: true,
    reason: "recursive force delete (rm -rf)",
  },
  {
    pattern: /\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f)\b/i,
    riskLevel: "destructive",
    sideEffect: "resets-data",
    strictRequired: true,
    reason: "discards uncommitted Git workspace state",
  },
  {
    pattern: /\bprisma\s+migrate\s+reset\b|\bdrizzle-kit\s+drop\b|\b(?:db|database)[:_-]reset\b|--force-reset\b/i,
    riskLevel: "destructive",
    sideEffect: "resets-data",
    strictRequired: true,
    reason: "resets or drops database state",
  },
  {
    pattern: /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i,
    riskLevel: "destructive",
    sideEffect: "resets-data",
    strictRequired: true,
    reason: "destructive SQL statement",
  },
  {
    pattern: /(?:^|[;&|\s])(?:python\d*(?:\.\d+)?|(?:uv|poetry|pipenv)\s+run(?:\s+python\d*)?)\s+(?:\S+\/)?manage\.py\s+flush(?=$|[;&|\s])|\balembic\s+downgrade\b|\bflask\s+db\s+downgrade\b|\bgoose\b[^;&|\n]*\s+(?:reset|down(?:-to)?)(?=$|[;&|\s])|\bmigrate\b[^;&|\n]*\s+(?:drop|down|force)(?=$|[;&|\s])/i,
    riskLevel: "destructive",
    sideEffect: "resets-data",
    strictRequired: true,
    reason: "resets or downgrades database state (Python/Go migration tool)",
  },
  {
    pattern: /\b(?:db|database)[:_-](?:setup|push|migrate|seed)\b|\bprisma\s+(?:migrate(?:\s+(?:deploy|dev))?|db\s+(?:push|seed))\b|\bdrizzle-kit\s+(?:push|migrate)\b|(?:^|[;&|\s])(?:npm|bun|pnpm|yarn)\s+(?:run\s+)?(?:migrate|seed)(?=$|[;&|\s])/i,
    riskLevel: "caution",
    sideEffect: "db-mutation",
    strictRequired: true,
    reason: "mutates or seeds database schema/data",
  },
  {
    pattern: /\balembic\s+(?:upgrade|stamp)\b|\bflask\s+db\s+upgrade\b|(?:^|[;&|\s])(?:python\d*(?:\.\d+)?|(?:uv|poetry|pipenv)\s+run(?:\s+python\d*)?)\s+(?:\S+\/)?manage\.py\s+migrate(?=$|[;&|\s])|\bgoose\b[^;&|\n]*\s+up(?:-by-one|-to)?(?=$|[;&|\s])|\bmigrate\b[^;&|\n]*\s+up(?=$|[;&|\s])/i,
    riskLevel: "caution",
    sideEffect: "db-mutation",
    strictRequired: true,
    reason: "applies Python/Go database migrations",
  },
  {
    pattern: /\b(?:nest|vercel|fly|wrangler|firebase|serverless|sls)\s+deploy\b|\bnpm\s+publish\b|\bgit\s+push\b[^\n]*\s(?:--force(?:-with-lease)?|-f)\b|(?:^|[;&|\s])(?:npm|bun|pnpm|yarn)\s+(?:run\s+)?deploy(?=$|[;&|\s])/i,
    riskLevel: "caution",
    sideEffect: "external-deploy",
    strictRequired: true,
    reason: "triggers deployment, publish, or force-push",
  },
  {
    pattern: /(?:^|\s)(?:--write|--fix)(?=$|[;&|\s])|\bformat:write\b|\bgo\s+clean\b[^;&|\n]*\s-(?:modcache|cache|testcache)(?=$|[;&|\s])/i,
    riskLevel: "caution",
    sideEffect: "writes-files",
    strictRequired: true,
    reason: "rewrites workspace files or clears build/module cache",
  },
  {
    pattern: /(?:^|[;&|\s])(?:npm|pnpm|yarn|bun)\s+(?:ci|install|i|add)(?=$|[;&|\s])|(?:^|[;&|\s])(?:pip\d*\s+install|uv\s+(?:sync|pip\s+install|add)|poetry\s+(?:install|add)|pipenv\s+install|go\s+(?:mod\s+download|install|get))(?=$|[;&|\s])/i,
    riskLevel: "caution",
    sideEffect: "installs-deps",
    strictRequired: false,
    reason: "installs dependencies",
  },
  {
    pattern: /\bdocker(?:\s+compose|-compose)\s+up\b/i,
    riskLevel: "caution",
    sideEffect: "starts-service",
    strictRequired: false,
    reason: "starts container services",
  },
];

function stripQuotedEchoArguments(command: string): string {
  return command.replace(/\b(?:echo|printf)\s+(?:"[^"]*"|'[^']*')/gi, "echo _");
}

/** Inspect a command string (and optional resolved script bodies) for operational risk and side effects. */
export function inspectCommandSafety(
  commandText: string,
  resolvedScriptBodies: string[] = [],
): CommandSafetyAssessment {
  const candidates = [commandText, ...resolvedScriptBodies].map(stripQuotedEchoArguments);
  let detectedRiskLevel: CommandRiskLevel = "safe";
  const detectedSideEffects = new Set<CommandSideEffect>();
  const reasons = new Set<string>();
  let requiresSafetyTagInStrict = false;

  for (const text of candidates) {
    for (const rule of SAFETY_RULES) {
      if (!rule.pattern.test(text)) continue;
      if (RISK_RANK[rule.riskLevel] > RISK_RANK[detectedRiskLevel]) {
        detectedRiskLevel = rule.riskLevel;
      }
      detectedSideEffects.add(rule.sideEffect);
      reasons.add(rule.reason);
      if (rule.strictRequired) requiresSafetyTagInStrict = true;
    }
  }

  return {
    detectedRiskLevel,
    detectedSideEffects: detectedSideEffects.size ? [...detectedSideEffects] : ["none"],
    requiresSafetyTagInStrict,
    reasons: [...reasons],
  };
}

/** Reject dangerous under-reporting and enforce strict safety declarations on high-risk commands. */
export function validateCommandSafetyDeclaration(
  commandText: string,
  declared: CommandSafetyDeclaration,
  assessment: CommandSafetyAssessment,
  options?: { strict?: boolean },
): void {
  if (declared.riskLevel === "safe" && assessment.requiresSafetyTagInStrict) {
    throw new Error(
      `Command "${commandText}" matches high-risk operations (${assessment.reasons.join("; ")}) and cannot be labeled riskLevel "safe".`,
    );
  }
  if (declared.riskLevel === "safe" && assessment.detectedRiskLevel === "destructive") {
    throw new Error(
      `Command "${commandText}" is destructive (${assessment.reasons.join("; ")}) and cannot be labeled riskLevel "safe".`,
    );
  }
  if (assessment.detectedRiskLevel === "destructive" && declared.riskLevel === "caution" &&
      declared.requiresConfirmation !== true) {
    throw new Error(
      `Destructive command "${commandText}" (${assessment.reasons.join("; ")}) must be marked riskLevel "destructive" or set requiresConfirmation: true.`,
    );
  }

  const hasSafetyMetadata = declared.riskLevel !== undefined || Boolean(declared.sideEffects?.length);
  if (options?.strict && assessment.requiresSafetyTagInStrict && !hasSafetyMetadata) {
    throw new Error(
      `Strict mode requires safety metadata (riskLevel and sideEffects) for high-risk command "${commandText}" (${assessment.reasons.join("; ")}).`,
    );
  }
}

const SAFETY_COPY = {
  en: {
    prefix: "Command safety",
    levels: { safe: "Safe", caution: "Caution", destructive: "Destructive" },
    effects: {
      none: "read-only",
      "installs-deps": "installs dependencies",
      "starts-service": "starts service",
      "writes-files": "modifies workspace files",
      "db-mutation": "modifies database",
      "resets-data": "resets or deletes data",
      "external-deploy": "deploys or publishes externally",
    },
    confirmRequired: "explicit confirmation required",
    confirmRecommended: "confirm before running",
  },
  th: {
    prefix: "ความปลอดภัยคำสั่ง",
    levels: { safe: "ปลอดภัย", caution: "ระวัง", destructive: "อันตราย" },
    effects: {
      none: "อ่านอย่างเดียว",
      "installs-deps": "ติดตั้ง dependency",
      "starts-service": "เปิดรัน service",
      "writes-files": "แก้ไขไฟล์ใน workspace",
      "db-mutation": "แก้ไขโครงสร้างหรือข้อมูลฐานข้อมูล",
      "resets-data": "ลบหรือรีเซ็ตข้อมูล",
      "external-deploy": "deploy หรือเผยแพร่ภายนอก",
    },
    confirmRequired: "ต้องยืนยันก่อนรันทุกครั้ง",
    confirmRecommended: "ควรยืนยันก่อนรัน",
  },
} as const;

const packageRunners = new Set(["npm", "bun", "pnpm"]);
const envAssignment = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Parse declared `npm/bun/pnpm run <script>` calls outside quotes in a command string. */
export function declaredScriptCalls(command: string): Array<{ runner: string; name: string }> {
  const calls: Array<{ runner: string; name: string }> = [];
  let token = "";
  let segment: string[] = [];
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const pushToken = () => {
    if (token) {
      segment.push(token);
      token = "";
    }
  };
  const flushSegment = () => {
    pushToken();
    let index = 0;
    while (index < segment.length && envAssignment.test(segment[index])) index++;
    const [runner, subcommand, scriptName] = segment.slice(index);
    if (runner && packageRunners.has(runner) && (subcommand === "run" || subcommand === "run-script") &&
        scriptName && /^[a-z\d][\w.:-]*$/i.test(scriptName)) {
      calls.push({ runner, name: scriptName });
    }
    segment = [];
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      token += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else token += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "(" || ch === ")") {
      flushSegment();
      if (ch === "|" && command[i + 1] === "|") i++;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      flushSegment();
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    token += ch;
  }
  flushSegment();
  return calls;
}

export function readPackageScripts(
  cwd: string,
  gitRoot: string,
  optional = false,
): { manifestPath: string; scripts: Record<string, unknown> | undefined } | undefined {
  const manifestPath = relative(gitRoot, resolve(cwd, "package.json")).split(sep).join("/");
  let manifestText: string;
  try {
    manifestText = readEvidenceFile(gitRoot, manifestPath).text;
  } catch (error) {
    if (optional && error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw new Error(`Could not read the npm script manifest: ${manifestPath}`, { cause: error });
  }
  let manifest: { scripts?: Record<string, unknown> } | null;
  try {
    manifest = JSON.parse(manifestText);
  } catch (error) {
    throw new Error(`Could not read the npm script manifest: ${manifestPath}`, { cause: error });
  }
  const scripts = manifest?.scripts;
  return {
    manifestPath,
    scripts: scripts && typeof scripts === "object" && !Array.isArray(scripts) ? scripts : undefined,
  };
}

export function assertDeclaredScript(
  manifestPath: string,
  scripts: Record<string, unknown> | undefined,
  name: string,
  runner = "npm",
) {
  const scriptBody = scripts && Object.hasOwn(scripts, name) ? scripts[name] : undefined;
  if (typeof scriptBody !== "string" || !scriptBody.trim()) {
    throw new Error(`${runner} script "${name}" is not declared in ${manifestPath}`);
  }
}

export interface RenderedSafetyNotice {
  line: string;
  guardRequired: boolean;
}

/** Build a localized command safety badge when metadata is declared (or return undefined if omitted). */
export function formatCommandSafetyLine(
  declared: CommandSafetyDeclaration,
  locale: "en" | "th",
  escape: (value: string) => string,
): RenderedSafetyNotice | undefined {
  const { riskLevel, sideEffects, requiresConfirmation, safetyNote } = declared;
  if (riskLevel === undefined && !sideEffects?.length &&
      requiresConfirmation === undefined && safetyNote === undefined) {
    return undefined;
  }

  const copy = SAFETY_COPY[locale];
  const level: CommandRiskLevel = riskLevel ??
    (sideEffects?.includes("resets-data")
      ? "destructive"
      : sideEffects && sideEffects.some((effect) => effect !== "none")
        ? "caution"
        : "safe");

  const effectLabels = (sideEffects ?? [])
    .map((effect) => copy.effects[effect])
    .filter(Boolean);

  const highImpact = sideEffects?.some((effect) => HIGH_IMPACT_EFFECTS.has(effect)) ?? false;
  const confirmText = level === "destructive"
    ? copy.confirmRequired
    : (requiresConfirmation === true || (requiresConfirmation !== false && (highImpact || level === "caution")))
      ? copy.confirmRecommended
      : undefined;

  const parts = [
    `**${copy.prefix} · ${copy.levels[level]}**`,
    ...(effectLabels.length ? [effectLabels.join(", ")] : []),
    ...(confirmText ? [confirmText] : []),
  ];
  const noteSuffix = safetyNote ? ` — ${escape(safetyNote)}` : "";
  return {
    line: `${parts.join(" · ")}${noteSuffix}`,
    guardRequired: level !== "safe" || requiresConfirmation === true,
  };
}
