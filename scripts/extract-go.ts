import { posix } from "node:path";
import { parseGoMod, parseGoWork } from "./discover-packages.js";
import { joinEndpointPath, nearestPackageDir } from "./extract-boundaries.js";
import type { Citation, Evidence, HttpBoundaries } from "./schema.js";

export interface GoExtractionInput {
  sources: Map<string, string>;
  tests: Set<string>;
  packageDirectories: string[];
  manifests?: Map<string, string>;
  activePaths?: Set<string>;
}

export interface GoExtractionResult {
  imports: Evidence["imports"];
  declarations: Evidence["declarations"];
  appPrefixes: HttpBoundaries["appPrefixes"];
  routes: HttpBoundaries["routes"];
}

type GoFramework = "net-http" | "gin" | "echo" | "fiber" | "chi";
type HttpMethod = HttpBoundaries["routes"][number]["method"];

interface GoPhysicalLine {
  lineNumber: number;
  code: string;
}

interface GoModuleEntry {
  dir: string;
  modulePath: string;
}

interface VarBinding {
  framework: GoFramework;
  prefix: string | null;
}

interface ChiScopeEntry {
  depth: number;
  paramVar: string;
  framework: GoFramework;
  prefix: string | null;
}

interface RawGoRoute {
  source: Citation;
  framework: GoFramework;
  method: HttpMethod;
  localPath: string;
  ownPrefix: string | null;
  filePath: string;
  funcName: string | null;
}

interface HelperCallEdge {
  source: Citation;
  targetDir: string;
  targetFunc: string;
  prefix: string | null;
}

const STANDARD_HTTP_METHODS = new Set<string>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "HEAD",
]);

const UPPER_HTTP_METHODS = new Map<string, HttpMethod>([
  ["GET", "GET"],
  ["POST", "POST"],
  ["PUT", "PUT"],
  ["PATCH", "PATCH"],
  ["DELETE", "DELETE"],
  ["OPTIONS", "OPTIONS"],
  ["HEAD", "HEAD"],
  ["Any", "ALL"],
]);

const TITLE_HTTP_METHODS = new Map<string, HttpMethod>([
  ["Get", "GET"],
  ["Post", "POST"],
  ["Put", "PUT"],
  ["Patch", "PATCH"],
  ["Delete", "DELETE"],
  ["Options", "OPTIONS"],
  ["Head", "HEAD"],
  ["All", "ALL"],
]);

function countTrailingBackslashes(text: string, indexBefore: number): number {
  let count = 0;
  for (let i = indexBefore; i >= 0 && text[i] === "\\"; i--) count++;
  return count;
}

/**
 * Strip Go line and block comments and neutralize multiline raw backtick string bodies
 * while preserving exact 1-based line numbers and keeping single-line literals intact.
 */
function scanGoLines(contents: string): GoPhysicalLine[] {
  const rawLines = contents.split(/\r?\n/);
  const result: GoPhysicalLine[] = [];
  let inBlockComment = false;
  let inMultilineRaw = false;

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const rawLine = rawLines[lineIdx];
    let out = "";
    let i = 0;

    if (inMultilineRaw) {
      const closeTick = rawLine.indexOf("`");
      if (closeTick === -1) {
        result.push({ lineNumber: lineIdx + 1, code: "" });
        continue;
      }
      out += "``";
      i = closeTick + 1;
      inMultilineRaw = false;
    }

    let inQuote: '"' | "'" | null = null;
    while (i < rawLine.length) {
      const ch = rawLine[i];
      if (inBlockComment) {
        if (ch === "*" && rawLine[i + 1] === "/") {
          inBlockComment = false;
          out += "  ";
          i += 2;
        } else {
          out += " ";
          i++;
        }
        continue;
      }

      if (inQuote) {
        out += ch;
        if (ch === inQuote && countTrailingBackslashes(rawLine, i - 1) % 2 === 0) {
          inQuote = null;
        }
        i++;
        continue;
      }

      if (ch === "/" && rawLine[i + 1] === "/") break;
      if (ch === "/" && rawLine[i + 1] === "*") {
        inBlockComment = true;
        out += "  ";
        i += 2;
        continue;
      }

      if (ch === "`") {
        const closeTick = rawLine.indexOf("`", i + 1);
        if (closeTick !== -1) {
          out += rawLine.slice(i, closeTick + 1);
          i = closeTick + 1;
          continue;
        }
        inMultilineRaw = true;
        out += "``";
        break;
      }

      if (ch === '"' || ch === "'") {
        inQuote = ch;
        out += ch;
        i++;
        continue;
      }

      out += ch;
      i++;
    }

    result.push({ lineNumber: lineIdx + 1, code: out.replace(/[ \t]+$/g, "") });
  }

  return result;
}

/** Replace contents inside `"..."`, `'...'`, and `` `...` `` literals with spaces. */
function maskGoStrings(text: string): string {
  let out = "";
  let quote: '"' | "'" | "`" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (quote === "`") {
        if (ch === "`") {
          out += "`";
          quote = null;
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
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function deltaBraceAndParen(maskedCode: string): { braceDelta: number; parenDelta: number } {
  let braceDelta = 0;
  let parenDelta = 0;
  for (let i = 0; i < maskedCode.length; i++) {
    const ch = maskedCode[i];
    if (ch === "{") braceDelta++;
    else if (ch === "}") braceDelta--;
    else if (ch === "(") parenDelta++;
    else if (ch === ")") parenDelta--;
  }
  return { braceDelta, parenDelta };
}

function unquoteGoLiteral(expr: string | undefined): string | null {
  if (!expr) return null;
  const trimmed = expr.trim();
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return null;
}

function splitTopLevelGoArgs(argsText: string): string[] {
  const masked = maskGoStrings(argsText);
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

function extractBalancedGoParens(text: string, openParenIdx: number): { content: string; closeIdx: number } | null {
  if (text[openParenIdx] !== "(") return null;
  const masked = maskGoStrings(text);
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

function collectGoModules(manifests?: Map<string, string>): {
  modules: GoModuleEntry[];
  workspaceDirs: Set<string>;
} {
  const modules: GoModuleEntry[] = [];
  const workspaceDirs = new Set<string>();
  if (!manifests) return { modules, workspaceDirs };

  for (const [manifestPath, contents] of [...manifests.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const base = posix.basename(manifestPath);
    const dir = posix.dirname(manifestPath);
    if (base === "go.mod") {
      const { name } = parseGoMod(contents);
      if (name) modules.push({ dir, modulePath: name });
    } else if (base === "go.work") {
      for (const rel of parseGoWork(contents)) {
        const resolvedDir = dir === "." ? rel : rel === "." ? dir : posix.join(dir, rel);
        workspaceDirs.add(resolvedDir);
      }
    }
  }

  modules.sort((a, b) => b.modulePath.length - a.modulePath.length || a.dir.localeCompare(b.dir));
  return { modules, workspaceDirs };
}

function buildGoDirectoryIndex(sources: Map<string, string>, tests: Set<string>): Map<string, string[]> {
  const byDir = new Map<string, string[]>();
  for (const filePath of [...sources.keys()].sort()) {
    if (tests.has(filePath)) continue;
    const dir = posix.dirname(filePath);
    const list = byDir.get(dir) ?? [];
    list.push(filePath);
    byDir.set(dir, list);
  }
  return byDir;
}

function selectRepresentativeGoFile(dir: string, files: string[] | undefined): string | null {
  if (!files || files.length === 0) return null;
  const dirBase = dir === "." ? "" : `${posix.basename(dir)}.go`;
  if (dirBase) {
    const exact = files.find((f) => posix.basename(f) === dirBase);
    if (exact) return exact;
  }
  const mainGo = files.find((f) => posix.basename(f) === "main.go");
  if (mainGo) return mainGo;
  const nonDoc = files.find((f) => posix.basename(f) !== "doc.go");
  return nonDoc ?? files[0];
}

function resolveGoImport(
  specifier: string,
  modules: GoModuleEntry[],
  nonTestByDir: Map<string, string[]>,
): { targetFile: string | null; targetDir: string | null } {
  for (const mod of modules) {
    if (specifier !== mod.modulePath && !specifier.startsWith(`${mod.modulePath}/`)) continue;
    const sub = specifier.slice(mod.modulePath.length).replace(/^\//, "");
    const targetDir = mod.dir === "." ? (sub || ".") : sub ? `${mod.dir}/${sub}` : mod.dir;
    const targetFile = selectRepresentativeGoFile(targetDir, nonTestByDir.get(targetDir));
    return { targetFile, targetDir };
  }
  return { targetFile: null, targetDir: null };
}

function classifyGoImportFramework(specifier: string): GoFramework | null {
  if (specifier === "net/http") return "net-http";
  if (/^github\.com\/gin-gonic\/gin(?:\/v\d+)?(?:\/|$)/.test(specifier)) return "gin";
  if (/^github\.com\/labstack\/echo(?:\/v\d+)?(?:\/|$)/.test(specifier)) return "echo";
  if (/^github\.com\/gofiber\/fiber(?:\/v\d+)?(?:\/|$)/.test(specifier)) return "fiber";
  if (/^github\.com\/go-chi\/chi(?:\/v\d+)?(?:\/|$)/.test(specifier)) return "chi";
  return null;
}

function findMatchingClosingBraceLine(lines: GoPhysicalLine[], startIdx: number, initialDepth: number): number {
  let depth = initialDepth;
  for (let i = startIdx; i < lines.length; i++) {
    const masked = maskGoStrings(lines[i].code);
    depth += deltaBraceAndParen(masked).braceDelta;
    if (depth <= 0) return i;
  }
  return lines.length - 1;
}

function extractReceiverTypeName(rawReceiver: string): string | null {
  const cleaned = rawReceiver.trim();
  if (!cleaned) return null;
  const parts = splitTopLevelGoArgs(cleaned);
  const first = parts[0]?.trim();
  if (!first) return null;
  const tokens = first.split(/\s+/);
  const typeExpr = tokens[tokens.length - 1] ?? "";
  const withoutPtr = typeExpr.replace(/^\*+/, "");
  const nameMatch = withoutPtr.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\[|$)/);
  return nameMatch ? nameMatch[1] : null;
}

function detectParamRouterBindings(paramsText: string): Array<{ varName: string; framework: GoFramework }> {
  const bindings: Array<{ varName: string; framework: GoFramework }> = [];
  for (const param of splitTopLevelGoArgs(paramsText)) {
    const tokens = param.trim().split(/\s+/);
    if (tokens.length < 2) continue;
    const varName = tokens[0].replace(/,+$/, "");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) continue;
    const typeExpr = tokens.slice(1).join(" ");
    let framework: GoFramework | null = null;
    if (/\*?http\.ServeMux\b/.test(typeExpr)) framework = "net-http";
    else if (/\*?gin\.(?:Engine|RouterGroup|IRoutes|IRouter)\b/.test(typeExpr)) framework = "gin";
    else if (/\*?echo\.(?:Echo|Group)\b/.test(typeExpr)) framework = "echo";
    else if (/\*?fiber\.(?:App|Router)\b/.test(typeExpr)) framework = "fiber";
    else if (/\*?chi\.(?:Router|Mux)\b/.test(typeExpr)) framework = "chi";
    if (framework) bindings.push({ varName, framework });
  }
  return bindings;
}

function combinePrefixes(parts: Array<string | null | undefined>): string | null {
  const clean = parts.filter((part): part is string => Boolean(part && part !== "/"));
  if (clean.length === 0) return null;
  const joined = joinEndpointPath(...clean);
  return joined === "/" ? null : joined;
}

function parseNetHttpPattern(rawPattern: string): { method: HttpMethod; localPath: string } {
  const go122Match = rawPattern.match(/^\s*(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\s+(\S+)\s*$/i);
  if (go122Match) {
    return {
      method: go122Match[1].toUpperCase() as HttpMethod,
      localPath: joinEndpointPath(go122Match[2]),
    };
  }
  return {
    method: "ALL",
    localPath: joinEndpointPath(rawPattern),
  };
}

function parseMethodArg(expr: string | undefined): HttpMethod | null {
  const literal = unquoteGoLiteral(expr);
  if (literal) {
    const upper = literal.trim().toUpperCase();
    return STANDARD_HTTP_METHODS.has(upper) ? (upper as HttpMethod) : null;
  }
  const constMatch = expr?.trim().match(/^(?:http|echo|fiber)\.Method(Get|Post|Put|Patch|Delete|Options|Head)$/);
  if (constMatch) {
    return constMatch[1].toUpperCase() as HttpMethod;
  }
  return null;
}

function stripGoPackageAliasPrefix(callLine: string): { receiver: string; method: string; openIdx: number } | null {
  const masked = maskGoStrings(callLine);
  const match = masked.match(/([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
  if (!match || match.index === undefined) return null;
  const parenIdx = masked.indexOf("(", match.index + match[1].length + match[2].length);
  return parenIdx === -1 ? null : { receiver: match[1], method: match[2], openIdx: parenIdx };
}

/**
 * Extract Go imports, top-level functions/methods/types, and HTTP boundaries (`net/http`, `Gin`,
 * `Echo`, `Fiber`, `Chi`) using a dependency-free lexical scanner.
 */
export function extractGoStructure(input: GoExtractionInput): GoExtractionResult {
  const { sources, tests, packageDirectories, manifests, activePaths } = input;
  const { modules } = collectGoModules(manifests);
  const nonTestByDir = buildGoDirectoryIndex(sources, tests);

  // Pre-pass: gather declared Go package name per directory so imports resolve cleanly.
  const packageNameByDir = new Map<string, string>();
  const scannedByFile = new Map<string, GoPhysicalLine[]>();
  for (const filePath of [...sources.keys()].sort()) {
    const contents = sources.get(filePath);
    if (contents === undefined) continue;
    const lines = scanGoLines(contents);
    scannedByFile.set(filePath, lines);
    if (!packageNameByDir.has(posix.dirname(filePath))) {
      for (const line of lines) {
        const pkgMatch = maskGoStrings(line.code).trim().match(/^package\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
        if (pkgMatch) {
          packageNameByDir.set(posix.dirname(filePath), pkgMatch[1]);
          break;
        }
      }
    }
  }

  const targetPaths = [...sources.keys()].filter((path) => !activePaths || activePaths.has(path));
  const imports: Evidence["imports"] = [];
  const declarations: Evidence["declarations"] = [];
  const appPrefixes: HttpBoundaries["appPrefixes"] = [];
  const rawRoutes: RawGoRoute[] = [];
  const helperCallEdges: HelperCallEdge[] = [];
  const helperParamHints = new Map<string, boolean>();

  for (const filePath of targetPaths) {
    const lines = scannedByFile.get(filePath);
    if (!lines) continue;

    const isTestFile = tests.has(filePath);
    const fileDir = posix.dirname(filePath);
    const pkgDir = nearestPackageDir(filePath, packageDirectories);

    const fileFrameworks = new Set<GoFramework>();
    const importPackageAliases = new Map<string, string>();
    importPackageAliases.set("", fileDir);

    let braceDepth = 0;
    let inImportGroup = false;
    let inTypeGroup = false;
    let currentFuncName: string | null = null;
    let currentVars = new Map<string, VarBinding>();
    const chiScopeStack: ChiScopeEntry[] = [];

    const activeVarBinding = (varName: string): VarBinding | undefined => {
      for (let s = chiScopeStack.length - 1; s >= 0; s--) {
        if (chiScopeStack[s].paramVar === varName) {
          return { framework: chiScopeStack[s].framework, prefix: chiScopeStack[s].prefix };
        }
      }
      return currentVars.get(varName);
    };

    const currentChiOuterPrefix = (): string | null => {
      for (let s = chiScopeStack.length - 1; s >= 0; s--) {
        if (chiScopeStack[s].prefix) return chiScopeStack[s].prefix;
      }
      return null;
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.code.trim();
      if (!trimmed) continue;

      const masked = maskGoStrings(trimmed);

      // Pop any exited Chi scopes or enclosing function scope after closing braces are processed at end of iteration,
      // or right away if leading `}`.
      if (inImportGroup) {
        if (masked === ")") {
          inImportGroup = false;
          continue;
        }
        const specMatch = trimmed.match(/^(?:([A-Za-z_][A-Za-z0-9_]*|\.|_)\s+)?("(?:[^"\\]|\\.)*"|`[^`]*`)$/);
        if (specMatch) {
          const aliasToken = specMatch[1];
          const spec = unquoteGoLiteral(specMatch[2]);
          if (spec) {
            const { targetFile, targetDir } = resolveGoImport(spec, modules, nonTestByDir);
            imports.push({
              source: { path: filePath, startLine: line.lineNumber, endLine: line.lineNumber },
              specifier: spec,
              target: targetFile,
              typeOnly: false,
            });
            const fw = classifyGoImportFramework(spec);
            if (fw) {
              fileFrameworks.add(fw);
              if (aliasToken && aliasToken !== "_" && aliasToken !== ".") {
                currentVars.set(aliasToken, { framework: fw, prefix: null });
              }
            }
            if (targetDir && aliasToken !== "_") {
              const pkgName = aliasToken ?? packageNameByDir.get(targetDir) ?? posix.basename(targetDir);
              if (pkgName) importPackageAliases.set(pkgName, targetDir);
            }
          }
        }
        continue;
      }

      if (inTypeGroup) {
        if (masked === ")") {
          inTypeGroup = false;
          continue;
        }
        const entryMatch = masked.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s*\[[^\]]*\])?(?:\s*=)?\s*(.*)$/);
        if (entryMatch) {
          const typeName = entryMatch[1];
          const restMasked = entryMatch[2];
          const kind: "interface" | "type" = /\binterface\b/.test(restMasked) ? "interface" : "type";
          const entryDelta = deltaBraceAndParen(masked).braceDelta;
          let endIdx = i;
          if (entryDelta > 0) {
            endIdx = findMatchingClosingBraceLine(lines, i + 1, entryDelta);
          }
          declarations.push({
            kind,
            name: typeName,
            source: { path: filePath, startLine: line.lineNumber, endLine: lines[endIdx].lineNumber },
          });
          i = endIdx;
        }
        continue;
      }

      // Top-level constructs (`braceDepth === 0`)
      if (braceDepth === 0) {
        if (/^import\s*\($/.test(masked)) {
          inImportGroup = true;
          continue;
        }

        const singleImportMatch = trimmed.match(/^import\s+(?:([A-Za-z_][A-Za-z0-9_]*|\.|_)\s+)?("(?:[^"\\]|\\.)*"|`[^`]*`)$/);
        if (singleImportMatch) {
          const aliasToken = singleImportMatch[1];
          const spec = unquoteGoLiteral(singleImportMatch[2]);
          if (spec) {
            const { targetFile, targetDir } = resolveGoImport(spec, modules, nonTestByDir);
            imports.push({
              source: { path: filePath, startLine: line.lineNumber, endLine: line.lineNumber },
              specifier: spec,
              target: targetFile,
              typeOnly: false,
            });
            const fw = classifyGoImportFramework(spec);
            if (fw) {
              fileFrameworks.add(fw);
              if (aliasToken && aliasToken !== "_" && aliasToken !== ".") {
                currentVars.set(aliasToken, { framework: fw, prefix: null });
              }
            }
            if (targetDir && aliasToken !== "_") {
              const pkgName = aliasToken ?? packageNameByDir.get(targetDir) ?? posix.basename(targetDir);
              if (pkgName) importPackageAliases.set(pkgName, targetDir);
            }
          }
          continue;
        }

        if (/^type\s*\($/.test(masked)) {
          inTypeGroup = true;
          continue;
        }

        const singleTypeMatch = masked.match(/^type\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\[[^\]]*\])?(?:\s*=)?\s*(.*)$/);
        if (singleTypeMatch) {
          const typeName = singleTypeMatch[1];
          const kind: "interface" | "type" = /\binterface\b/.test(singleTypeMatch[2]) ? "interface" : "type";
          const delta = deltaBraceAndParen(masked).braceDelta;
          let endIdx = i;
          if (delta > 0) {
            endIdx = findMatchingClosingBraceLine(lines, i + 1, delta);
          }
          declarations.push({
            kind,
            name: typeName,
            source: { path: filePath, startLine: line.lineNumber, endLine: lines[endIdx].lineNumber },
          });
          i = endIdx;
          continue;
        }

        if (/^func\b/.test(masked)) {
          // Accumulate multi-line function header until `{` at braceDepth > 0 or line ends without open paren.
          let headerEndIdx = i;
          let headerText = trimmed;
          let headerMasked = masked;
          let { braceDelta, parenDelta } = deltaBraceAndParen(headerMasked);
          while ((parenDelta > 0 || (!headerMasked.includes("{") && !/\)\s*$/.test(headerMasked) && headerEndIdx === i && trimmed.endsWith(","))) &&
                 headerEndIdx + 1 < lines.length) {
            headerEndIdx++;
            const nextTrim = lines[headerEndIdx].code.trim();
            if (!nextTrim) continue;
            headerText += " " + nextTrim;
            const nextMasked = maskGoStrings(nextTrim);
            headerMasked += " " + nextMasked;
            const d = deltaBraceAndParen(nextMasked);
            parenDelta += d.parenDelta;
            braceDelta += d.braceDelta;
          }

          const funcMatch = headerMasked.match(
            /^func\s*(?:\(([^)]*)\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)?\(/,
          );
          if (funcMatch) {
            const recvText = funcMatch[1];
            const baseFnName = funcMatch[2];
            const recvType = recvText ? extractReceiverTypeName(recvText) : null;
            const declName = recvType ? `${recvType}.${baseFnName}` : baseFnName;

            let endIdx = headerEndIdx;
            if (braceDelta > 0) {
              endIdx = findMatchingClosingBraceLine(lines, headerEndIdx + 1, braceDelta);
            }
            declarations.push({
              kind: "function",
              name: declName,
              source: { path: filePath, startLine: line.lineNumber, endLine: lines[endIdx].lineNumber },
            });

            if (braceDelta > 0) {
              currentFuncName = baseFnName;
              currentVars = new Map();
              // Pre-seed imported `net/http` `http` identifier cleanly.
              if (fileFrameworks.has("net-http")) {
                currentVars.set("http", { framework: "net-http", prefix: null });
              }
              const paramsOpenIdx = headerMasked.indexOf("(", funcMatch[0].length - 1);
              const extractedParams = extractBalancedGoParens(headerText, paramsOpenIdx);
              if (extractedParams) {
                const paramBindings = detectParamRouterBindings(extractedParams.content);
                for (const b of paramBindings) {
                  currentVars.set(b.varName, { framework: b.framework, prefix: null });
                  if (!isTestFile) helperParamHints.set(`${fileDir}::${baseFnName}`, true);
                }
              }
              braceDepth = braceDelta;
              i = headerEndIdx;
              continue;
            }
            i = headerEndIdx;
            continue;
          }
        }

        // Handle package-level variable initialization or update braceDepth normally if `{` present.
        const dTop = deltaBraceAndParen(masked);
        if (dTop.braceDelta > 0) {
          braceDepth += dTop.braceDelta;
        }
        continue;
      }

      // Inside function/block body (`braceDepth > 0`)
      // Collect multiline call statement when parens remain open, stopping cleanly at block `{` headers (e.g. chi `Route`).
      let stmtText = trimmed;
      let stmtMasked = masked;
      let stmtEndIdx = i;
      let { braceDelta, parenDelta } = deltaBraceAndParen(stmtMasked);
      while (parenDelta > 0 && !(braceDelta > 0 && /\{\s*$/.test(stmtMasked)) && stmtEndIdx + 1 < lines.length) {
        stmtEndIdx++;
        const nextTrim = lines[stmtEndIdx].code.trim();
        if (!nextTrim) continue;
        stmtText += " " + nextTrim;
        const nextMasked = maskGoStrings(nextTrim);
        stmtMasked += " " + nextMasked;
        const d = deltaBraceAndParen(nextMasked);
        parenDelta += d.parenDelta;
        braceDelta += d.braceDelta;
      }
      i = stmtEndIdx;

      const stmtCitation: Citation = {
        path: filePath,
        startLine: line.lineNumber,
        endLine: lines[stmtEndIdx].lineNumber,
      };

      if (!isTestFile && fileFrameworks.size > 0) {
        // 0. Chi scoped route (`r.Route("/api", func(sub chi.Router) {`)
        const chiRouteBlock = stmtText.match(
          /^([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*Route\s*\(\s*("(?:[^"\\]|\\.)*"|`[^`]*`)\s*,\s*func\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\b[^{]*\{\s*$/,
        );
        if (chiRouteBlock) {
          const [, recv, prefixLit, subParam] = chiRouteBlock;
          const binding = activeVarBinding(recv);
          const rawPrefix = unquoteGoLiteral(prefixLit);
          if ((binding?.framework === "chi" || (!binding && fileFrameworks.has("chi"))) &&
              rawPrefix !== null && braceDelta > 0) {
            const stepPrefix = joinEndpointPath(rawPrefix);
            const fullPrefix = combinePrefixes([binding?.prefix ?? currentChiOuterPrefix(), stepPrefix]);
            if (stepPrefix !== "/") {
              appPrefixes.push({
                source: stmtCitation,
                framework: "chi",
                directory: pkgDir,
                globalPrefix: stepPrefix,
                versionType: null,
                defaultVersion: null,
              });
            }
            chiScopeStack.push({
              depth: braceDepth + braceDelta,
              paramVar: subParam,
              framework: "chi",
              prefix: fullPrefix,
            });
          }
          braceDepth = Math.max(0, braceDepth + braceDelta);
          continue;
        }

        // 1. Router constructor assignments (`r := gin.Default()`, `mux := http.NewServeMux()`, `v1 := r.Group("/api/v1")`)
        const ctorAssignMatch = stmtText.match(
          /^(?:var\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::?=)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
        );
        if (ctorAssignMatch) {
          const [, lhsVar, recv, methodName] = ctorAssignMatch;
          const ctorOpenIdx = stmtText.indexOf("(", stmtText.indexOf(methodName));
          const extracted = extractBalancedGoParens(stmtText, ctorOpenIdx);
          const args = extracted ? splitTopLevelGoArgs(extracted.content) : [];

          if (recv === "http" && methodName === "NewServeMux" && fileFrameworks.has("net-http")) {
            currentVars.set(lhsVar, { framework: "net-http", prefix: null });
          } else if (recv === "gin" && (methodName === "Default" || methodName === "New") && fileFrameworks.has("gin")) {
            currentVars.set(lhsVar, { framework: "gin", prefix: null });
          } else if (recv === "echo" && methodName === "New" && fileFrameworks.has("echo")) {
            currentVars.set(lhsVar, { framework: "echo", prefix: null });
          } else if (recv === "fiber" && methodName === "New" && fileFrameworks.has("fiber")) {
            currentVars.set(lhsVar, { framework: "fiber", prefix: null });
          } else if (recv === "chi" && methodName === "NewRouter" && fileFrameworks.has("chi")) {
            currentVars.set(lhsVar, { framework: "chi", prefix: null });
          } else if (methodName === "Group") {
            const origin = activeVarBinding(recv) ?? inferSingleGoHttpFramework(fileFrameworks);
            const rawPrefix = unquoteGoLiteral(args[0]);
            if (origin && rawPrefix !== null) {
              const combined = combinePrefixes([origin.prefix, joinEndpointPath(rawPrefix)]);
              currentVars.set(lhsVar, { framework: origin.framework, prefix: combined });
              const cleanGroup = joinEndpointPath(rawPrefix);
              if (cleanGroup !== "/") {
                appPrefixes.push({
                  source: stmtCitation,
                  framework: origin.framework,
                  directory: pkgDir,
                  globalPrefix: cleanGroup,
                  versionType: null,
                  defaultVersion: null,
                });
              }
            }
          }
        }

        // 2. Method calls & chained `.Group("/prefix").GET(...)` routes
        const initialCall = stripGoPackageAliasPrefix(stmtText);
        if (initialCall) {
          let { receiver, method, openIdx } = initialCall;
          let extracted = extractBalancedGoParens(stmtText, openIdx);
          let binding = activeVarBinding(receiver);

          while (extracted && method === "Group") {
            const groupArgs = splitTopLevelGoArgs(extracted.content);
            const rawGroup = unquoteGoLiteral(groupArgs[0]);
            const rest = stmtText.slice(extracted.closeIdx + 1);
            const chainMatch = rest.match(/^\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
            if (!chainMatch || rawGroup === null) break;

            const origin = binding ?? inferSingleGoHttpFramework(fileFrameworks);
            const cleanStep = joinEndpointPath(rawGroup);
            if (cleanStep !== "/" && origin) {
              appPrefixes.push({
                source: stmtCitation,
                framework: origin.framework,
                directory: pkgDir,
                globalPrefix: cleanStep,
                versionType: null,
                defaultVersion: null,
              });
            }
            binding = origin
              ? { framework: origin.framework, prefix: combinePrefixes([origin.prefix, cleanStep]) }
              : undefined;
            method = chainMatch[1];
            openIdx = extracted.closeIdx + 1 + rest.indexOf("(");
            extracted = extractBalancedGoParens(stmtText, openIdx);
          }

          if (extracted) {
            const args = splitTopLevelGoArgs(extracted.content);

            if (method === "Mount" && (binding?.framework === "chi" || (!binding && fileFrameworks.has("chi")))) {
              const rawPrefix = unquoteGoLiteral(args[0]);
              if (rawPrefix !== null) {
                const stepPrefix = joinEndpointPath(rawPrefix);
                const fullMountPrefix = combinePrefixes([binding?.prefix ?? currentChiOuterPrefix(), stepPrefix]);
                if (stepPrefix !== "/") {
                  appPrefixes.push({
                    source: stmtCitation,
                    framework: "chi",
                    directory: pkgDir,
                    globalPrefix: stepPrefix,
                    versionType: null,
                    defaultVersion: null,
                  });
                }
                const targetCall = args[1]?.trim().match(/^(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
                if (targetCall) {
                  const targetPkgDir = targetCall[1] ? importPackageAliases.get(targetCall[1]) : fileDir;
                  if (targetPkgDir !== undefined) {
                    helperCallEdges.push({
                      source: stmtCitation,
                      targetDir: targetPkgDir,
                      targetFunc: targetCall[2],
                      prefix: fullMountPrefix,
                    });
                  }
                }
              }
            } else if ((method === "HandleFunc" || method === "Handle") &&
                       (binding?.framework === "net-http" || receiver === "http" ||
                        (!binding && fileFrameworks.has("net-http") && args.length >= 2))) {
              const rawPattern = unquoteGoLiteral(args[0]);
              if (rawPattern !== null && args.length >= 2) {
                const { method: httpMethod, localPath } = parseNetHttpPattern(rawPattern);
                rawRoutes.push({
                  source: stmtCitation,
                  framework: "net-http",
                  method: httpMethod,
                  localPath,
                  ownPrefix: binding?.prefix ?? null,
                  filePath,
                  funcName: currentFuncName,
                });
              }
            } else if ((method === "Add" || method === "Method") && args.length >= 3) {
              const fw = binding?.framework ?? (
                method === "Method" && fileFrameworks.has("chi")
                  ? "chi"
                  : fileFrameworks.has("echo")
                    ? "echo"
                    : fileFrameworks.has("fiber")
                      ? "fiber"
                      : null
              );
              const parsedMethod = parseMethodArg(args[0]);
              const rawPath = unquoteGoLiteral(args[1]);
              if (fw && parsedMethod && rawPath !== null) {
                rawRoutes.push({
                  source: stmtCitation,
                  framework: fw,
                  method: parsedMethod,
                  localPath: joinEndpointPath(rawPath),
                  ownPrefix: binding?.prefix ?? currentChiOuterPrefix(),
                  filePath,
                  funcName: currentFuncName,
                });
              }
            } else {
              // Standard framework route method (`.GET`, `.Get`, `.Post`, `.Any`, `.All`)
              const resolvedMethod = resolveGoRouteMethod(method, binding?.framework ?? inferSingleGoHttpFramework(fileFrameworks)?.framework ?? null);
              const fw = binding?.framework ?? inferSingleGoHttpFramework(fileFrameworks)?.framework ?? null;
              const rawPath = unquoteGoLiteral(args[0]);
              if (resolvedMethod && fw && rawPath !== null && args.length >= 2 &&
                  (binding || rawPath.startsWith("/"))) {
                rawRoutes.push({
                  source: stmtCitation,
                  framework: fw,
                  method: resolvedMethod,
                  localPath: joinEndpointPath(rawPath),
                  ownPrefix: binding?.prefix ?? (fw === "chi" ? currentChiOuterPrefix() : null),
                  filePath,
                  funcName: currentFuncName,
                });
              }
            }
          }
        }

        // 3. Helper function mount calls: `RegisterUserRoutes(v1)` or `handlers.Register(v1)`
        const helperCallMatch = stmtMasked.match(/^(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\(([^()]+)\)$/);
        if (helperCallMatch) {
          const [, pkgAlias, fnName] = helperCallMatch;
          const callOpenIdx = stmtText.indexOf("(");
          const extracted = extractBalancedGoParens(stmtText, callOpenIdx);
          if (extracted) {
            const callArgs = splitTopLevelGoArgs(extracted.content);
            for (const argExpr of callArgs) {
              const trimmedArg = argExpr.trim();
              if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmedArg)) continue;
              const argBinding = activeVarBinding(trimmedArg);
              if (!argBinding?.prefix) continue;
              const targetDir = pkgAlias ? importPackageAliases.get(pkgAlias) : fileDir;
              if (targetDir !== undefined) {
                helperCallEdges.push({
                  source: stmtCitation,
                  targetDir,
                  targetFunc: fnName,
                  prefix: argBinding.prefix,
                });
              }
            }
          }
        }
      }

      braceDepth = Math.max(0, braceDepth + braceDelta);
      while (chiScopeStack.length > 0 && braceDepth < chiScopeStack[chiScopeStack.length - 1].depth) {
        chiScopeStack.pop();
      }
      if (braceDepth === 0) {
        currentFuncName = null;
        currentVars = new Map();
      }
    }
  }

  // Propagate unambiguous helper call/mount prefixes into helper routes.
  const helperPrefixes = new Map<string, Set<string>>();
  for (const edge of helperCallEdges) {
    if (!edge.prefix) continue;
    const key = `${edge.targetDir}::${edge.targetFunc}`;
    const set = helperPrefixes.get(key) ?? new Set<string>();
    set.add(edge.prefix);
    helperPrefixes.set(key, set);
  }

  const routes: HttpBoundaries["routes"] = rawRoutes.map((route) => {
    let mountPrefix = route.ownPrefix;
    if (route.funcName) {
      const key = `${posix.dirname(route.filePath)}::${route.funcName}`;
      const callerPrefixes = helperPrefixes.get(key);
      if (callerPrefixes?.size === 1) {
        mountPrefix = combinePrefixes([[...callerPrefixes][0], route.ownPrefix]);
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

  return {
    imports,
    declarations,
    appPrefixes,
    routes,
  };
}

function inferSingleGoHttpFramework(frameworks: Set<GoFramework>): VarBinding | null {
  if (frameworks.size === 1) {
    return { framework: [...frameworks][0], prefix: null };
  }
  const nonStd = [...frameworks].filter((f) => f !== "net-http");
  if (nonStd.length === 1) {
    return { framework: nonStd[0], prefix: null };
  }
  return null;
}

function resolveGoRouteMethod(methodName: string, framework: GoFramework | null): HttpMethod | null {
  if (!framework) return UPPER_HTTP_METHODS.get(methodName) ?? TITLE_HTTP_METHODS.get(methodName) ?? null;
  if (framework === "gin" || framework === "echo") return UPPER_HTTP_METHODS.get(methodName) ?? null;
  if (framework === "fiber" || framework === "chi") return TITLE_HTTP_METHODS.get(methodName) ?? null;
  return null;
}
