import { posix } from "node:path";
import { joinEndpointPath, nearestPackageDir } from "./extract-boundaries.js";
import type { Citation, Evidence, HttpBoundaries } from "./schema.js";

export interface PythonExtractionInput {
  sources: Map<string, string>;
  tests: Set<string>;
  packageDirectories: string[];
  manifests?: Map<string, string>;
  activePaths?: Set<string>;
}

export interface PythonExtractionResult {
  imports: Evidence["imports"];
  declarations: Evidence["declarations"];
  appPrefixes: HttpBoundaries["appPrefixes"];
  routes: HttpBoundaries["routes"];
}

interface PhysicalLine {
  lineNumber: number;
  indent: number;
  code: string;
}

interface StatementSegment {
  lineNumber: number;
  text: string;
}

interface LogicalStatement {
  startLine: number;
  endLine: number;
  endLineIndex: number;
  indent: number;
  text: string;
  segments: StatementSegment[];
}

interface ResolvedPythonModule {
  resolvedPath: string | null;
  isPackageInit: boolean;
}

type PythonFramework = "fastapi" | "flask" | "django";
type HttpMethod = HttpBoundaries["routes"][number]["method"];

interface PendingDecorator {
  source: Citation;
  receiver: string;
  op: string;
  argsText: string;
}

interface RouterMountEdge {
  source: Citation;
  framework: "fastapi" | "flask";
  parentFile: string;
  parentVar: string;
  targetFile: string;
  targetVar: string | null;
  prefix: string | null;
}

interface DjangoIncludeEdge {
  source: Citation;
  parentFile: string;
  targetFile: string;
  prefix: string | null;
}

interface RawPythonRoute {
  source: Citation;
  framework: PythonFramework;
  method: HttpMethod;
  localPath: string;
  filePath: string;
  receiverVar: string | null;
  ownPrefix: string | null;
}

const HTTP_METHOD_NAMES = new Set<string>([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "head",
]);

const ROUTE_METHODS_VALID = new Set<string>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "HEAD",
  "ALL",
]);

const NON_HTTP_DECORATOR_RECEIVERS = new Set<string>([
  "pytest",
  "unittest",
  "click",
  "typer",
  "celery",
  "shared_task",
  "functools",
  "dataclasses",
  "abc",
  "typing",
  "property",
  "staticmethod",
  "classmethod",
  "asynccontextmanager",
  "contextmanager",
  "requests_mock",
  "responses",
  "mock",
]);

function countTrailingBackslashes(text: string, indexBefore: number): number {
  let count = 0;
  for (let i = indexBefore; i >= 0 && text[i] === "\\"; i--) count++;
  return count;
}

function measureIndent(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 4;
    else break;
  }
  return width;
}

/**
 * Strip `#` comments and neutralize multiline triple-quoted string bodies while preserving
 * exact 1-based line numbers and keeping single-line string literals intact.
 */
function scanPythonLines(contents: string): PhysicalLine[] {
  const rawLines = contents.split(/\r?\n/);
  const result: PhysicalLine[] = [];
  let inTripleQuote: { quote: "'" | '"'; openedIndent: number } | null = null;

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const rawLine = rawLines[lineIdx];
    let out = "";
    let i = 0;
    let lineIndentOverride: number | null = null;

    if (inTripleQuote) {
      const triple = inTripleQuote.quote.repeat(3);
      const closeIdx = rawLine.indexOf(triple);
      if (closeIdx === -1) {
        result.push({ lineNumber: lineIdx + 1, indent: 0, code: "" });
        continue;
      }
      lineIndentOverride = inTripleQuote.openedIndent;
      out = `${" ".repeat(inTripleQuote.openedIndent)}${triple}${triple}`;
      i = closeIdx + 3;
      inTripleQuote = null;
    }

    let inSingleQuote: "'" | '"' | null = null;
    while (i < rawLine.length) {
      const ch = rawLine[i];
      if (inSingleQuote) {
        out += ch;
        if (ch === inSingleQuote && countTrailingBackslashes(rawLine, i - 1) % 2 === 0) {
          inSingleQuote = null;
        }
        i++;
        continue;
      }

      if (ch === "#") break;

      if ((ch === "'" || ch === '"') && rawLine.slice(i, i + 3) === ch.repeat(3)) {
        const quote = ch;
        const triple = quote.repeat(3);
        const closeIdx = findClosingTripleOnSameLine(rawLine, i + 3, triple);
        if (closeIdx !== -1) {
          out += rawLine.slice(i, closeIdx + 3);
          i = closeIdx + 3;
          continue;
        }
        inTripleQuote = { quote, openedIndent: measureIndent(rawLine) };
        out += `${triple}${triple}`;
        break;
      }

      if (ch === "'" || ch === '"') {
        inSingleQuote = ch;
        out += ch;
        i++;
        continue;
      }

      out += ch;
      i++;
    }

    const code = out.replace(/[ \t]+$/g, "");
    const indent = lineIndentOverride !== null && /^\s*(?:'''|""")/.test(code)
      ? lineIndentOverride
      : measureIndent(code);
    result.push({ lineNumber: lineIdx + 1, indent, code });
  }

  return result;
}

function findClosingTripleOnSameLine(line: string, start: number, triple: string): number {
  for (let i = start; i <= line.length - 3; i++) {
    if (line.slice(i, i + 3) === triple && countTrailingBackslashes(line, i - 1) % 2 === 0) {
      return i;
    }
  }
  return -1;
}

/** Replace string literal contents with spaces so delimiter/bracket checks ignore string chars. */
function maskStrings(text: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  let triple = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (triple) {
        if (text.slice(i, i + 3) === quote.repeat(3) && countTrailingBackslashes(text, i - 1) % 2 === 0) {
          out += quote.repeat(3);
          i += 2;
          quote = null;
          triple = false;
        } else {
          out += " ";
        }
        continue;
      }
      if (ch === quote && countTrailingBackslashes(text, i - 1) % 2 === 0) {
        out += quote;
        quote = null;
      } else {
        out += " ";
      }
      continue;
    }
    if ((ch === "'" || ch === '"') && text.slice(i, i + 3) === ch.repeat(3)) {
      quote = ch;
      triple = true;
      out += ch.repeat(3);
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      triple = false;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function updateBracketDepth(maskedCode: string, depth: number): number {
  for (let i = 0; i < maskedCode.length; i++) {
    const ch = maskedCode[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
  }
  return depth;
}

function endsWithContinuationBackslash(code: string): boolean {
  const trimmed = code.trimEnd();
  return trimmed.endsWith("\\") && countTrailingBackslashes(trimmed, trimmed.length - 1) % 2 === 1;
}

function stripTrailingBackslash(code: string): string {
  const trimmed = code.trimEnd();
  if (endsWithContinuationBackslash(trimmed)) return trimmed.slice(0, -1).trimEnd();
  return trimmed;
}

function groupLogicalStatements(lines: PhysicalLine[]): LogicalStatement[] {
  const statements: LogicalStatement[] = [];
  let startLine = 0;
  let indent = 0;
  let depth = 0;
  let continuing = false;
  let segments: StatementSegment[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.code.trim();

    if (segments.length === 0) {
      if (!trimmed) continue;
      startLine = line.lineNumber;
      indent = line.indent;
      depth = 0;
    } else if (!trimmed) {
      continue;
    }

    const masked = maskStrings(line.code);
    depth = updateBracketDepth(masked, depth);
    continuing = endsWithContinuationBackslash(line.code);
    segments.push({ lineNumber: line.lineNumber, text: stripTrailingBackslash(trimmed) });

    if (depth === 0 && !continuing) {
      statements.push({
        startLine,
        endLine: line.lineNumber,
        endLineIndex: i,
        indent,
        text: segments.map((s) => s.text).join(" ").replace(/\s+/g, " ").trim(),
        segments,
      });
      segments = [];
    }
  }

  if (segments.length > 0) {
    const last = segments[segments.length - 1];
    statements.push({
      startLine,
      endLine: last.lineNumber,
      endLineIndex: lines.length - 1,
      indent,
      text: segments.map((s) => s.text).join(" ").replace(/\s+/g, " ").trim(),
      segments,
    });
  }

  return statements;
}

/** Determine whether a `def`/`class` header ends on `stmt` with an inline body or starts an indented suite. */
function isOneLinerHeader(stmtText: string): boolean {
  const masked = maskStrings(stmtText);
  let depth = 0;
  let colonIdx = -1;
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === ":" && depth === 0) colonIdx = i;
  }
  if (colonIdx === -1) return true;
  return masked.slice(colonIdx + 1).trim().length > 0;
}

function findBlockEndLine(stmt: LogicalStatement, lines: PhysicalLine[]): number {
  if (isOneLinerHeader(stmt.text)) return stmt.endLine;
  let lastBodyLine = stmt.endLine;
  for (let i = stmt.endLineIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.code.trim()) continue;
    if (line.indent <= stmt.indent) break;
    lastBodyLine = line.lineNumber;
  }
  return lastBodyLine;
}

function extractBalancedParenContent(text: string, openParenIdx: number): { content: string; closeIdx: number } | null {
  if (text[openParenIdx] !== "(") return null;
  const masked = maskStrings(text);
  let depth = 0;
  for (let i = openParenIdx; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) {
        return { content: text.slice(openParenIdx + 1, i), closeIdx: i };
      }
    }
  }
  return null;
}

function splitTopLevelArgs(argsText: string): string[] {
  const masked = maskStrings(argsText);
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      const piece = argsText.slice(start, i).trim();
      if (piece) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = argsText.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parsePythonCallArgs(argsText: string): { positional: string[]; kwargs: Map<string, string> } {
  const positional: string[] = [];
  const kwargs = new Map<string, string>();
  for (const part of splitTopLevelArgs(argsText)) {
    const masked = maskStrings(part);
    const kwMatch = masked.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/);
    if (kwMatch) {
      const eqPos = part.indexOf("=");
      kwargs.set(kwMatch[1], part.slice(eqPos + 1).trim());
    } else {
      positional.push(part);
    }
  }
  return { positional, kwargs };
}

function extractPythonStringLiteral(expr: string | undefined): string | null {
  if (!expr) return null;
  let i = 0;
  const trimmed = expr.trim();
  let result = "";
  let foundAny = false;

  while (i < trimmed.length) {
    while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
    if (i >= trimmed.length) break;

    let prefix = "";
    while (i < trimmed.length && /[rRuUbBfF]/.test(trimmed[i])) {
      prefix += trimmed[i].toLowerCase();
      i++;
    }
    if (prefix.includes("f")) return null;
    if (prefix.length > 2) return null;

    const quote = trimmed[i];
    if (quote !== "'" && quote !== '"') return null;

    const isTriple = trimmed.slice(i, i + 3) === quote.repeat(3);
    const startOffset = isTriple ? 3 : 1;
    i += startOffset;
    const contentStart = i;
    let closed = false;

    while (i < trimmed.length) {
      if (isTriple) {
        if (trimmed.slice(i, i + 3) === quote.repeat(3) && countTrailingBackslashes(trimmed, i - 1) % 2 === 0) {
          result += trimmed.slice(contentStart, i);
          i += 3;
          closed = true;
          break;
        }
      } else if (trimmed[i] === quote && countTrailingBackslashes(trimmed, i - 1) % 2 === 0) {
        result += trimmed.slice(contentStart, i);
        i += 1;
        closed = true;
        break;
      }
      i++;
    }
    if (!closed) return null;
    foundAny = true;
  }

  return foundAny ? result : null;
}

function extractPythonStringList(expr: string | undefined): string[] {
  if (!expr) return [];
  const trimmed = expr.trim();
  if (!(trimmed.startsWith("[") && trimmed.endsWith("]")) &&
      !(trimmed.startsWith("(") && trimmed.endsWith(")"))) {
    return [];
  }
  const inner = trimmed.slice(1, -1);
  const items: string[] = [];
  for (const part of splitTopLevelArgs(inner)) {
    const str = extractPythonStringLiteral(part);
    if (str !== null) items.push(str);
  }
  return items;
}

function detectSrcSearchRoots(
  sources: Map<string, string>,
  packageDirectories: string[],
  manifests?: Map<string, string>,
): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const addRoot = (root: string): void => {
    const clean = root === "" ? "." : root.replace(/^\.\/+|\/+$/g, "") || ".";
    if (seen.has(clean)) return;
    seen.add(clean);
    roots.push(clean);
  };

  for (const pkgDir of packageDirectories) {
    const srcCandidate = pkgDir === "." ? "src" : `${pkgDir}/src`;
    if (hasAnySourceUnder(sources, srcCandidate)) addRoot(srcCandidate);
    addRoot(pkgDir);
  }
  for (const path of sources.keys()) {
    if (posix.basename(path) === "manage.py") {
      addRoot(posix.dirname(path));
    }
  }
  if (manifests) {
    for (const [manifestPath, contents] of manifests) {
      if (!manifestPath.endsWith("pyproject.toml")) continue;
      const pkgDir = posix.dirname(manifestPath);
      const whereMatch = contents.match(/where\s*=\s*\[\s*["']([^"']+)["']/);
      if (whereMatch?.[1]) {
        const cleaned = whereMatch[1].replace(/^\.\/+|\/+$/g, "");
        const resolved = pkgDir === "." ? (cleaned || ".") : (cleaned && cleaned !== "." ? `${pkgDir}/${cleaned}` : pkgDir);
        addRoot(resolved);
      }
    }
  }
  if (hasAnySourceUnder(sources, "src")) addRoot("src");
  addRoot(".");
  return roots;
}

function hasAnySourceUnder(sources: Map<string, string>, dir: string): boolean {
  if (dir === ".") return sources.size > 0;
  const prefix = `${dir}/`;
  for (const path of sources.keys()) {
    if (path.startsWith(prefix)) return true;
  }
  return false;
}

function buildOrderedSearchRoots(filePath: string, globalRoots: string[]): string[] {
  const fileDir = posix.dirname(filePath);
  const scored = [...globalRoots].map((root, index) => {
    const isEnclosing = root === "." || fileDir === root || filePath.startsWith(`${root}/`);
    return {
      root,
      index,
      priority: isEnclosing ? (root.endsWith("/src") || root === "src" ? 0 : 1) : 2,
      specificity: root === "." ? 0 : root.length,
    };
  });
  scored.sort((a, b) => a.priority - b.priority || b.specificity - a.specificity || a.index - b.index);
  return scored.map((entry) => entry.root);
}

function resolveCandidateInBase(
  sources: Map<string, string>,
  baseDir: string,
  modParts: string[],
): ResolvedPythonModule {
  const joined = modParts.length === 0
    ? baseDir
    : baseDir === "."
      ? modParts.join("/")
      : `${baseDir}/${modParts.join("/")}`;

  if (modParts.length > 0) {
    if (sources.has(`${joined}.py`)) return { resolvedPath: `${joined}.py`, isPackageInit: false };
    if (sources.has(`${joined}.pyi`)) return { resolvedPath: `${joined}.pyi`, isPackageInit: false };
  }
  const initPy = joined === "." ? "__init__.py" : `${joined}/__init__.py`;
  if (sources.has(initPy)) return { resolvedPath: initPy, isPackageInit: true };
  const initPyi = joined === "." ? "__init__.pyi" : `${joined}/__init__.pyi`;
  if (sources.has(initPyi)) return { resolvedPath: initPyi, isPackageInit: true };
  return { resolvedPath: null, isPackageInit: false };
}

function resolvePythonModule(
  sources: Map<string, string>,
  fromFile: string,
  dots: number,
  moduleRest: string,
  globalRoots: string[],
): ResolvedPythonModule {
  const modParts = moduleRest ? moduleRest.split(".").filter(Boolean) : [];

  if (dots > 0) {
    const fromDir = posix.dirname(fromFile);
    let anchorSegments = fromDir === "." ? [] : fromDir.split("/");
    const stepsUp = dots - 1;
    if (stepsUp > anchorSegments.length) return { resolvedPath: null, isPackageInit: false };
    anchorSegments = anchorSegments.slice(0, anchorSegments.length - stepsUp);
    const anchorBase = anchorSegments.length === 0 ? "." : anchorSegments.join("/");
    return resolveCandidateInBase(sources, anchorBase, modParts);
  }

  for (const root of buildOrderedSearchRoots(fromFile, globalRoots)) {
    const resolved = resolveCandidateInBase(sources, root, modParts);
    if (resolved.resolvedPath) return resolved;
  }
  return { resolvedPath: null, isPackageInit: false };
}

function directoryExistsInSearchRoots(
  sources: Map<string, string>,
  fromFile: string,
  dots: number,
  moduleRest: string,
  globalRoots: string[],
): boolean {
  const modParts = moduleRest ? moduleRest.split(".").filter(Boolean) : [];
  if (dots > 0) {
    const fromDir = posix.dirname(fromFile);
    let anchorSegments = fromDir === "." ? [] : fromDir.split("/");
    const stepsUp = dots - 1;
    if (stepsUp > anchorSegments.length) return false;
    anchorSegments = anchorSegments.slice(0, anchorSegments.length - stepsUp);
    const joined = [...anchorSegments, ...modParts].join("/");
    return hasAnySourceUnder(sources, joined || ".");
  }
  for (const root of buildOrderedSearchRoots(fromFile, globalRoots)) {
    const joined = modParts.length === 0
      ? root
      : root === "."
        ? modParts.join("/")
        : `${root}/${modParts.join("/")}`;
    if (hasAnySourceUnder(sources, joined)) return true;
  }
  return false;
}

function stripRegexAnchors(pattern: string): string {
  return pattern.replace(/^\^+/, "").replace(/\$+$/, "");
}

function normalizeHttpMethods(names: string[], fallback: HttpMethod[]): HttpMethod[] {
  const methods: HttpMethod[] = [];
  for (const raw of names) {
    const upper = raw.trim().toUpperCase();
    if (ROUTE_METHODS_VALID.has(upper)) methods.push(upper as HttpMethod);
  }
  return methods.length > 0 ? methods : fallback;
}

function findUrlpatternsSlices(
  stmt: LogicalStatement,
  rawLineStrings: Map<number, string>,
): Array<{ lineNumber: number; text: string }> {
  const full = stmt.segments.map((s) => ({
    lineNumber: s.lineNumber,
    text: rawLineStrings.get(s.lineNumber) ?? s.text,
  }));
  const joined = full.map((s) => s.text).join("\n");
  const listStart = joined.indexOf("[");
  if (listStart === -1) return [];

  // Walk character offsets while tracking exact 1-based physical lineNumber.
  const lineOffsets: Array<{ start: number; lineNumber: number }> = [];
  let cursor = 0;
  for (const seg of full) {
    lineOffsets.push({ start: cursor, lineNumber: seg.lineNumber });
    cursor += seg.text.length + 1;
  }
  const lineAtOffset = (offset: number): number => {
    let best = stmt.startLine;
    for (const entry of lineOffsets) {
      if (entry.start <= offset) best = entry.lineNumber;
      else break;
    }
    return best;
  };

  const masked = maskStrings(joined);
  const results: Array<{ lineNumber: number; text: string }> = [];
  const callRegex = /\b(?:re_path|path|url)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = callRegex.exec(masked)) !== null) {
    const openIdx = joined.indexOf("(", match.index);
    const extracted = extractBalancedParenContent(joined, openIdx);
    if (!extracted) continue;
    results.push({
      lineNumber: lineAtOffset(match.index),
      text: joined.slice(match.index, extracted.closeIdx + 1),
    });
    callRegex.lastIndex = extracted.closeIdx + 1;
  }
  return results;
}

/**
 * Extract Python imports, declarations, and FastAPI/Flask/Django HTTP boundaries
 * using a dependency-free comment/string/indentation scanner.
 */
export function extractPythonStructure(input: PythonExtractionInput): PythonExtractionResult {
  const { sources, tests, packageDirectories, manifests, activePaths } = input;
  const globalRoots = detectSrcSearchRoots(sources, packageDirectories, manifests);
  const targetPaths = [...sources.keys()].filter((path) => !activePaths || activePaths.has(path));

  const imports: Evidence["imports"] = [];
  const declarations: Evidence["declarations"] = [];
  const appPrefixes: HttpBoundaries["appPrefixes"] = [];
  const rawRoutes: RawPythonRoute[] = [];

  const appVarsByFile = new Map<string, Map<string, { framework: "fastapi" | "flask"; rootPath: string | null }>>();
  const routerVarsByFile = new Map<string, Map<string, { framework: "fastapi" | "flask"; ownPrefix: string | null }>>();
  const importedModulesByFile = new Map<string, Map<string, string>>();
  const importedSymbolsByFile = new Map<string, Map<string, { targetFile: string; originalName: string }>>();
  const routerMounts: RouterMountEdge[] = [];
  const djangoIncludes: DjangoIncludeEdge[] = [];
  const djangoRouteFileDirs = new Map<string, Set<string>>();

  for (const filePath of targetPaths) {
    const contents = sources.get(filePath);
    if (contents === undefined) continue;

    const lines = scanPythonLines(contents);
    const statements = groupLogicalStatements(lines);
    const rawLineMap = new Map<number, string>(lines.map((l) => [l.lineNumber, l.code.trim()]));

    const fileApps = new Map<string, { framework: "fastapi" | "flask"; rootPath: string | null }>();
    const fileRouters = new Map<string, { framework: "fastapi" | "flask"; ownPrefix: string | null }>();
    const fileImportedModules = new Map<string, string>();
    const fileImportedSymbols = new Map<string, { targetFile: string; originalName: string }>();
    appVarsByFile.set(filePath, fileApps);
    routerVarsByFile.set(filePath, fileRouters);
    importedModulesByFile.set(filePath, fileImportedModules);
    importedSymbolsByFile.set(filePath, fileImportedSymbols);

    const isTestFile = tests.has(filePath);
    const pkgDir = nearestPackageDir(filePath, packageDirectories);
    let importsHttpFramework = false;
    let detectedHttpHintFramework: "fastapi" | "flask" | null = null;
    let typeCheckingIndent: number | null = null;
    let pendingDecorators: PendingDecorator[] = [];

    for (const stmt of statements) {
      const citation: Citation = { path: filePath, startLine: stmt.startLine, endLine: stmt.endLine };
      if (typeCheckingIndent !== null && stmt.indent <= typeCheckingIndent) {
        typeCheckingIndent = null;
      }
      if (/^if\s+(?:typing\.)?TYPE_CHECKING\s*:/.test(stmt.text)) {
        typeCheckingIndent = stmt.indent;
        pendingDecorators = [];
        continue;
      }
      const inTypeChecking = typeCheckingIndent !== null && stmt.indent > typeCheckingIndent;

      // 1. Decorators (must attach directly to an upcoming def/async def)
      if (stmt.text.startsWith("@")) {
        const decMatch = stmt.text.match(
          /^@([A-Za-z_][A-Za-z0-9_]*)\.(get|post|put|patch|delete|options|head|route|api_route)\s*\(([\s\S]*)\)$/,
        );
        if (decMatch && !isTestFile) {
          pendingDecorators.push({
            source: citation,
            receiver: decMatch[1],
            op: decMatch[2],
            argsText: decMatch[3],
          });
        }
        continue;
      }

      // 2. Top-level declarations (`def`, `async def`, `class`)
      const declMatch = stmt.indent === 0
        ? stmt.text.match(/^(?:(async)\s+def|def)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[|\()/) ||
          stmt.text.match(/^(class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/)
        : null;
      if (declMatch) {
        const kind: "function" | "class" = declMatch[1] === "class" ? "class" : "function";
        const declName = declMatch[2];
        const endLine = findBlockEndLine(stmt, lines);
        declarations.push({
          kind,
          name: declName,
          source: { path: filePath, startLine: stmt.startLine, endLine },
        });

        if (kind === "function" && !isTestFile && pendingDecorators.length > 0) {
          for (const dec of pendingDecorators) {
            emitPythonDecoratorRoute(
              dec,
              filePath,
              fileApps,
              fileRouters,
              importsHttpFramework ? detectedHttpHintFramework : null,
              rawRoutes,
            );
          }
        }
        pendingDecorators = [];
        continue;
      }

      // Reset any unmatched decorators once a non-declaration statement executes.
      pendingDecorators = [];

      // 3. Imports
      const importMatch = stmt.text.match(/^import\s+(.+)$/);
      if (importMatch) {
        for (const item of splitTopLevelArgs(importMatch[1])) {
          const itemMatch = item.match(/^([A-Za-z_][A-Za-z0-9_.]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/);
          if (!itemMatch) continue;
          const modSpec = itemMatch[1];
          const alias = itemMatch[2] ?? modSpec.split(".")[0];
          const resolved = resolvePythonModule(sources, filePath, 0, modSpec, globalRoots);
          imports.push({
            source: citation,
            specifier: modSpec,
            target: resolved.resolvedPath,
            typeOnly: inTypeChecking,
          });
          if (resolved.resolvedPath && !itemMatch[2] && modSpec.includes(".")) {
            // `import app.routers.users` binds `app`, usually followed by full dotted access;
            // still index exact module alias when `as` is used.
          } else if (resolved.resolvedPath) {
            fileImportedModules.set(alias, resolved.resolvedPath);
          }
          if (modSpec === "fastapi" || modSpec.startsWith("fastapi.")) {
            importsHttpFramework = true;
            detectedHttpHintFramework = "fastapi";
          } else if (modSpec === "flask" || modSpec.startsWith("flask.")) {
            importsHttpFramework = true;
            detectedHttpHintFramework = detectedHttpHintFramework ?? "flask";
          }
        }
        continue;
      }

      const fromMatch = stmt.text.match(/^from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(.+)$/);
      if (fromMatch) {
        const fromSpec = fromMatch[1];
        const dotMatch = fromSpec.match(/^(\.*)(.*)$/)!;
        const dots = dotMatch[1].length;
        const moduleRest = dotMatch[2];
        const rawItems = fromMatch[2].trim();
        const unwrappedItems = rawItems.startsWith("(") && rawItems.endsWith(")")
          ? rawItems.slice(1, -1)
          : rawItems;
        const itemEntries = splitTopLevelArgs(unwrappedItems).map((item) => {
          const m = item.match(/^(\*|[A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/);
          return m ? { name: m[1], alias: m[2] ?? m[1] } : null;
        }).filter((entry): entry is { name: string; alias: string } => entry !== null);

        if (moduleRest === "fastapi" || moduleRest.startsWith("fastapi.")) {
          importsHttpFramework = true;
          detectedHttpHintFramework = "fastapi";
        } else if (moduleRest === "flask" || moduleRest.startsWith("flask.")) {
          importsHttpFramework = true;
          detectedHttpHintFramework = detectedHttpHintFramework ?? "flask";
        }

        const baseResolved = resolvePythonModule(sources, filePath, dots, moduleRest, globalRoots);
        const canResolveSubmodules =
          moduleRest === "" ||
          baseResolved.isPackageInit ||
          (!baseResolved.resolvedPath && directoryExistsInSearchRoots(sources, filePath, dots, moduleRest, globalRoots));

        if (canResolveSubmodules && itemEntries.some((entry) => entry.name !== "*")) {
          const unmatched: typeof itemEntries = [];
          for (const entry of itemEntries) {
            if (entry.name === "*") {
              unmatched.push(entry);
              continue;
            }
            const subModRest = moduleRest ? `${moduleRest}.${entry.name}` : entry.name;
            const subResolved = resolvePythonModule(sources, filePath, dots, subModRest, globalRoots);
            if (subResolved.resolvedPath) {
              const subSpec = dots > 0
                ? `${".".repeat(dots)}${subModRest}`
                : subModRest;
              imports.push({
                source: citation,
                specifier: subSpec,
                target: subResolved.resolvedPath,
                typeOnly: inTypeChecking,
              });
              fileImportedModules.set(entry.alias, subResolved.resolvedPath);
            } else {
              unmatched.push(entry);
            }
          }
          if (unmatched.length > 0) {
            imports.push({
              source: citation,
              specifier: fromSpec,
              target: baseResolved.resolvedPath,
              typeOnly: inTypeChecking,
            });
            if (baseResolved.resolvedPath) {
              for (const entry of unmatched) {
                if (entry.name !== "*") {
                  fileImportedSymbols.set(entry.alias, {
                    targetFile: baseResolved.resolvedPath,
                    originalName: entry.name,
                  });
                }
              }
            }
          }
        } else {
          imports.push({
            source: citation,
            specifier: fromSpec,
            target: baseResolved.resolvedPath,
            typeOnly: inTypeChecking,
          });
          if (baseResolved.resolvedPath) {
            for (const entry of itemEntries) {
              if (entry.name !== "*") {
                fileImportedSymbols.set(entry.alias, {
                  targetFile: baseResolved.resolvedPath,
                  originalName: entry.name,
                });
              }
            }
          }
        }
        continue;
      }

      if (isTestFile) continue;

      // 4. HTTP app / router / blueprint creation
      const assignMatch = stmt.text.match(
        /^([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*[^=]+)?\s*=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)?(FastAPI|APIRouter|Flask|Blueprint)\s*\(([\s\S]*)\)$/,
      );
      if (assignMatch) {
        const varName = assignMatch[1];
        const ctor = assignMatch[2];
        const { kwargs } = parsePythonCallArgs(assignMatch[3]);
        if (ctor === "FastAPI") {
          const rawRoot = extractPythonStringLiteral(kwargs.get("root_path")) ??
            extractPythonStringLiteral(kwargs.get("prefix"));
          const rootPath = rawRoot ? joinEndpointPath(rawRoot) : null;
          fileApps.set(varName, { framework: "fastapi", rootPath });
          if (rootPath && rootPath !== "/") {
            appPrefixes.push({
              source: citation,
              framework: "fastapi",
              directory: pkgDir,
              globalPrefix: rootPath,
              versionType: null,
              defaultVersion: null,
            });
          }
        } else if (ctor === "Flask") {
          fileApps.set(varName, { framework: "flask", rootPath: null });
        } else if (ctor === "APIRouter") {
          const rawPrefix = extractPythonStringLiteral(kwargs.get("prefix"));
          const ownPrefix = rawPrefix ? joinEndpointPath(rawPrefix) : null;
          fileRouters.set(varName, { framework: "fastapi", ownPrefix: ownPrefix === "/" ? null : ownPrefix });
        } else if (ctor === "Blueprint") {
          const rawPrefix = extractPythonStringLiteral(kwargs.get("url_prefix"));
          const ownPrefix = rawPrefix ? joinEndpointPath(rawPrefix) : null;
          fileRouters.set(varName, { framework: "flask", ownPrefix: ownPrefix === "/" ? null : ownPrefix });
        }
        continue;
      }

      // 5. Router / Blueprint mounting calls (`include_router`, `register_blueprint`)
      const mountMatch = stmt.text.match(
        /^([A-Za-z_][A-Za-z0-9_]*)\.(include_router|register_blueprint)\s*\(([\s\S]*)\)$/,
      );
      if (mountMatch) {
        const parentVar = mountMatch[1];
        const method = mountMatch[2];
        const framework: "fastapi" | "flask" = method === "register_blueprint" ? "flask" : "fastapi";
        const { positional, kwargs } = parsePythonCallArgs(mountMatch[3]);
        const targetExpr = (positional[0] ?? kwargs.get("router") ?? kwargs.get("blueprint"))?.trim();
        const rawPrefix = extractPythonStringLiteral(
          framework === "flask" ? kwargs.get("url_prefix") : kwargs.get("prefix"),
        );
        const mountPrefix = rawPrefix ? joinEndpointPath(rawPrefix) : null;
        const normalizedPrefix = mountPrefix && mountPrefix !== "/" ? mountPrefix : null;

        if (normalizedPrefix) {
          appPrefixes.push({
            source: citation,
            framework,
            directory: pkgDir,
            globalPrefix: normalizedPrefix,
            versionType: null,
            defaultVersion: null,
          });
        }

        const resolvedTarget = resolvePythonMountTarget(
          filePath,
          targetExpr,
          fileRouters,
          fileImportedModules,
          fileImportedSymbols,
        );
        if (resolvedTarget) {
          routerMounts.push({
            source: citation,
            framework,
            parentFile: filePath,
            parentVar,
            targetFile: resolvedTarget.targetFile,
            targetVar: resolvedTarget.targetVar,
            prefix: normalizedPrefix,
          });
        }
        continue;
      }

      // 6. Django `urlpatterns = [...]` / `urlpatterns += [...]`
      if (/^urlpatterns\s*(?:\+)?=\s*\[/.test(stmt.text)) {
        for (const callSlice of findUrlpatternsSlices(stmt, rawLineMap)) {
          const openIdx = callSlice.text.indexOf("(");
          const extracted = extractBalancedParenContent(callSlice.text, openIdx);
          if (!extracted) continue;
          const isRePath = callSlice.text.startsWith("re_path") || callSlice.text.startsWith("url");
          const { positional } = parsePythonCallArgs(extracted.content);
          const rawRoute = extractPythonStringLiteral(positional[0]);
          if (rawRoute === null) continue;
          const cleanRoute = isRePath ? stripRegexAnchors(rawRoute) : rawRoute;
          const viewExpr = positional[1]?.trim() ?? "";
          const callCitation: Citation = {
            path: filePath,
            startLine: callSlice.lineNumber,
            endLine: callSlice.lineNumber,
          };

          const includeMatch = viewExpr.match(/^include\s*\(([\s\S]*)\)$/);
          if (includeMatch) {
            const targetFile = resolveDjangoIncludeTarget(
              sources,
              filePath,
              includeMatch[1],
              fileImportedModules,
              fileImportedSymbols,
              globalRoots,
            );
            const normalizedPrefix = cleanRoute ? joinEndpointPath(cleanRoute) : null;
            const prefixOrNull = normalizedPrefix && normalizedPrefix !== "/" ? normalizedPrefix : null;
            if (prefixOrNull) {
              appPrefixes.push({
                source: callCitation,
                framework: "django",
                directory: pkgDir,
                globalPrefix: prefixOrNull,
                versionType: null,
                defaultVersion: null,
              });
            }
            if (targetFile) {
              djangoIncludes.push({
                source: callCitation,
                parentFile: filePath,
                targetFile,
                prefix: prefixOrNull,
              });
            }
            continue;
          }

          if (viewExpr) {
            const localPath = joinEndpointPath(cleanRoute);
            rawRoutes.push({
              source: callCitation,
              framework: "django",
              method: "ALL",
              localPath,
              filePath,
              receiverVar: null,
              ownPrefix: null,
            });
            const dirs = djangoRouteFileDirs.get(filePath) ?? new Set<string>();
            dirs.add(pkgDir);
            djangoRouteFileDirs.set(filePath, dirs);
          }
        }
      }
    }
  }

  // Propagate outer mount prefixes onto raw routes.
  const routes = resolveMountedPythonRoutes(
    rawRoutes,
    appVarsByFile,
    routerMounts,
    djangoIncludes,
  );

  return {
    imports,
    declarations,
    appPrefixes,
    routes,
  };
}

function emitPythonDecoratorRoute(
  dec: PendingDecorator,
  filePath: string,
  fileApps: Map<string, { framework: "fastapi" | "flask"; rootPath: string | null }>,
  fileRouters: Map<string, { framework: "fastapi" | "flask"; ownPrefix: string | null }>,
  hintFramework: "fastapi" | "flask" | null,
  outRoutes: RawPythonRoute[],
): void {
  if (NON_HTTP_DECORATOR_RECEIVERS.has(dec.receiver)) return;

  const appInfo = fileApps.get(dec.receiver);
  const routerInfo = fileRouters.get(dec.receiver);
  const framework = appInfo?.framework ?? routerInfo?.framework ?? hintFramework;
  if (!framework) return;

  const { positional, kwargs } = parsePythonCallArgs(dec.argsText);
  const rawPath = extractPythonStringLiteral(positional[0] ?? kwargs.get("path") ?? kwargs.get("rule"));
  if (rawPath === null) return;
  if (!appInfo && !routerInfo && !rawPath.startsWith("/")) return;

  const lowerOp = dec.op.toLowerCase();
  let methods: HttpMethod[];
  if (HTTP_METHOD_NAMES.has(lowerOp)) {
    methods = [lowerOp.toUpperCase() as HttpMethod];
  } else if (lowerOp === "route") {
    methods = normalizeHttpMethods(extractPythonStringList(kwargs.get("methods")), ["GET"]);
  } else if (lowerOp === "api_route") {
    methods = normalizeHttpMethods(extractPythonStringList(kwargs.get("methods")), ["ALL"]);
  } else {
    return;
  }

  const localPath = joinEndpointPath(rawPath);
  const ownPrefix = routerInfo?.ownPrefix ?? null;

  for (const method of methods) {
    outRoutes.push({
      source: dec.source,
      framework,
      method,
      localPath,
      filePath,
      receiverVar: dec.receiver,
      ownPrefix,
    });
  }
}

function resolvePythonMountTarget(
  filePath: string,
  targetExpr: string | undefined,
  localRouters: Map<string, unknown>,
  importedModules: Map<string, string>,
  importedSymbols: Map<string, { targetFile: string; originalName: string }>,
): { targetFile: string; targetVar: string | null } | null {
  if (!targetExpr) return null;
  const clean = targetExpr.trim();
  const dotted = clean.match(/^([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)$/);
  if (dotted) {
    const [, modAlias, attrName] = dotted;
    const modFile = importedModules.get(modAlias);
    if (modFile) return { targetFile: modFile, targetVar: attrName };
    const sym = importedSymbols.get(modAlias);
    if (sym) return { targetFile: sym.targetFile, targetVar: attrName };
    return null;
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(clean)) {
    if (localRouters.has(clean)) return { targetFile: filePath, targetVar: clean };
    const sym = importedSymbols.get(clean);
    if (sym) return { targetFile: sym.targetFile, targetVar: sym.originalName };
    const modFile = importedModules.get(clean);
    if (modFile) return { targetFile: modFile, targetVar: null };
  }
  return null;
}

function resolveDjangoIncludeTarget(
  sources: Map<string, string>,
  filePath: string,
  includeArgsText: string,
  importedModules: Map<string, string>,
  importedSymbols: Map<string, { targetFile: string; originalName: string }>,
  globalRoots: string[],
): string | null {
  const { positional } = parsePythonCallArgs(includeArgsText);
  const first = positional[0]?.trim();
  if (!first) return null;

  let modName = extractPythonStringLiteral(first);
  if (!modName && first.startsWith("(") && first.endsWith(")")) {
    const tupleItems = splitTopLevelArgs(first.slice(1, -1));
    modName = extractPythonStringLiteral(tupleItems[0]);
  }
  if (modName) {
    const fileDir = posix.dirname(filePath);
    const parentDir = posix.dirname(fileDir);
    const extraRoots = [...new Set([parentDir, fileDir, ...globalRoots])];
    const resolved = resolvePythonModule(sources, filePath, 0, modName, extraRoots);
    return resolved.resolvedPath;
  }

  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(first)) {
    return importedModules.get(first) ?? importedSymbols.get(first)?.targetFile ?? null;
  }
  return null;
}

function combinePrefixChain(parts: Array<string | null | undefined>): string | null {
  const filtered = parts.filter((part): part is string => Boolean(part && part !== "/"));
  if (filtered.length === 0) return null;
  const joined = joinEndpointPath(...filtered);
  return joined === "/" ? null : joined;
}

function resolveMountedPythonRoutes(
  rawRoutes: RawPythonRoute[],
  appVarsByFile: Map<string, Map<string, { framework: "fastapi" | "flask"; rootPath: string | null }>>,
  routerMounts: RouterMountEdge[],
  djangoIncludes: DjangoIncludeEdge[],
): HttpBoundaries["routes"] {
  // FastAPI/Flask router mount propagation (BFS from root apps / unmounted mount edges)
  const mountsByTarget = new Map<string, Set<string>>();

  const edgesByTarget = new Map<string, RouterMountEdge[]>();
  for (const edge of routerMounts) {
    const key = `${edge.targetFile}::${edge.targetVar ?? "*"}`;
    const list = edgesByTarget.get(key) ?? [];
    list.push(edge);
    edgesByTarget.set(key, list);
  }

  const computeOuterPrefixes = (
    filePath: string,
    varName: string | null,
    visited: Set<string>,
  ): Set<string> => {
    const key = `${filePath}::${varName ?? "*"}`;
    const cached = mountsByTarget.get(key);
    if (cached) return cached;

    if (visited.has(key)) return new Set();
    const nextVisited = new Set(visited);
    nextVisited.add(key);

    const exactEdges = edgesByTarget.get(key) ?? [];
    const wildEdges = varName ? (edgesByTarget.get(`${filePath}::*`) ?? []) : [];
    const incoming = [...exactEdges, ...wildEdges];
    const resolved = new Set<string>();

    for (const edge of incoming) {
      const parentAppRoot = appVarsByFile.get(edge.parentFile)?.get(edge.parentVar)?.rootPath ?? null;
      const parentOuter = computeOuterPrefixes(edge.parentFile, edge.parentVar, nextVisited);
      if (parentOuter.size === 0) {
        const combined = combinePrefixChain([parentAppRoot, edge.prefix]);
        if (combined) resolved.add(combined);
      } else {
        for (const prefix of parentOuter) {
          const combined = combinePrefixChain([prefix, edge.prefix]);
          if (combined) resolved.add(combined);
        }
      }
    }

    if (incoming.length === 0 && varName) {
      const appRoot = appVarsByFile.get(filePath)?.get(varName)?.rootPath;
      if (appRoot && appRoot !== "/") resolved.add(appRoot);
    }

    mountsByTarget.set(key, resolved);
    return resolved;
  };

  // Django include prefix propagation
  const djangoIncludesByTarget = new Map<string, DjangoIncludeEdge[]>();
  for (const edge of djangoIncludes) {
    const list = djangoIncludesByTarget.get(edge.targetFile) ?? [];
    list.push(edge);
    djangoIncludesByTarget.set(edge.targetFile, list);
  }

  const computeDjangoPrefixes = (filePath: string, visited: Set<string>): Set<string> => {
    if (visited.has(filePath)) return new Set();
    const nextVisited = new Set(visited);
    nextVisited.add(filePath);
    const incoming = djangoIncludesByTarget.get(filePath) ?? [];
    const resolved = new Set<string>();
    for (const edge of incoming) {
      const parentPrefixes = computeDjangoPrefixes(edge.parentFile, nextVisited);
      if (parentPrefixes.size === 0) {
        if (edge.prefix) resolved.add(edge.prefix);
      } else {
        for (const parentPrefix of parentPrefixes) {
          const combined = combinePrefixChain([parentPrefix, edge.prefix]);
          if (combined) resolved.add(combined);
        }
      }
    }
    return resolved;
  };

  return rawRoutes.map((route) => {
    let mountPrefix = route.ownPrefix;
    if (route.framework === "django") {
      const outer = computeDjangoPrefixes(route.filePath, new Set());
      if (outer.size === 1) {
        mountPrefix = combinePrefixChain([[...outer][0], route.ownPrefix]);
      }
    } else {
      const outer = computeOuterPrefixes(route.filePath, route.receiverVar, new Set());
      if (outer.size === 1) {
        mountPrefix = combinePrefixChain([[...outer][0], route.ownPrefix]);
      }
    }
    return {
      source: route.source,
      framework: route.framework,
      method: route.method,
      localPath: route.localPath,
      mountPrefix: mountPrefix ?? null,
      fullPathHint: mountPrefix ? joinEndpointPath(mountPrefix, route.localPath) : route.localPath,
    };
  });
}
