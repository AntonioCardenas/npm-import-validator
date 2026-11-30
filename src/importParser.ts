import * as moduleBuiltin from "module";

export type ParsedImportType =
  | "import"
  | "require"
  | "dynamic-import"
  | "export"
  | "package-json";

export type DependencyGroup =
  | "dependencies"
  | "devDependencies"
  | "peerDependencies"
  | "optionalDependencies";

export interface LineColumn {
  line: number;
  character: number;
}

export interface TextLocation {
  start: LineColumn;
  end: LineColumn;
}

export interface ParsedImport {
  rawSpecifier: string;
  packageName: string;
  importType: ParsedImportType;
  isTypeOnly: boolean;
  isBuiltin: boolean;
  statementStartOffset: number;
  statementEndOffset: number;
  specifierStartOffset: number;
  specifierEndOffset: number;
  statementLocation: TextLocation;
  specifierLocation: TextLocation;
  dependencyGroup?: DependencyGroup;
  versionRange?: string;
}

export interface ParseImportsOptions {
  pathAliases?: string[];
  includeBuiltins?: boolean;
  includeVscodeBuiltin?: boolean;
}

const FALLBACK_NODE_BUILTINS: readonly string[] = [
  "assert",
  "assert/strict",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "dns/promises",
  "domain",
  "events",
  "fs",
  "fs/promises",
  "http",
  "http2",
  "https",
  "inspector",
  "inspector/promises",
  "module",
  "net",
  "os",
  "path",
  "path/posix",
  "path/win32",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "readline/promises",
  "repl",
  "stream",
  "stream/consumers",
  "stream/promises",
  "stream/web",
  "string_decoder",
  "sys",
  "timers",
  "timers/promises",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "util/types",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
];

const RUNTIME_BUILTIN_MODULES: ReadonlySet<string> = (() => {
  const set = new Set<string>(FALLBACK_NODE_BUILTINS);
  const runtimeList = (
    moduleBuiltin as unknown as { builtinModules?: readonly string[] }
  ).builtinModules;
  if (Array.isArray(runtimeList)) {
    for (const mod of runtimeList) {
      set.add(mod);
    }
  }
  set.add("electron");
  return set;
})();

const BUILTIN_PROTOCOL_PREFIXES: readonly string[] = [
  "node:",
  "bun:",
  "cloudflare:",
  "deno:",
  "virtual:",
];

const LOCAL_URL_PREFIXES: readonly string[] = [
  "http://",
  "https://",
  "data:",
  "file:",
];

const DEPENDENCY_SECTIONS: ReadonlySet<string> = new Set<DependencyGroup>([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
]);

/**
 * Efficient line/column lookup table (0-indexed UTF-16 line & character offsets).
 */
export class LineIndex {
  private readonly lineStarts: number[];

  constructor(text: string) {
    this.lineStarts = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10 /* \n */) {
        this.lineStarts.push(i + 1);
      }
    }
  }

  offsetToPosition(offset: number): LineColumn {
    const clamped = Math.max(0, offset);
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      if (this.lineStarts[mid] <= clamped) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    const line = Math.max(0, high);
    return {
      line,
      character: clamped - this.lineStarts[line],
    };
  }

  offsetsToLocation(startOffset: number, endOffset: number): TextLocation {
    return {
      start: this.offsetToPosition(startOffset),
      end: this.offsetToPosition(endOffset),
    };
  }
}

function stripSpecifierQuery(specifier: string): string {
  const qIndex = specifier.indexOf("?");
  const hIndex = specifier.indexOf("#");
  let cut = specifier.length;
  if (qIndex !== -1 && qIndex < cut) {
    cut = qIndex;
  }
  if (hIndex !== -1 && hIndex < cut && !specifier.startsWith("#")) {
    cut = hIndex;
  }
  return cut === specifier.length ? specifier : specifier.slice(0, cut);
}

/**
 * Detects Node.js and modern JS runtime built-in modules (`fs`, `path`, `perf_hooks`,
 * `node:*`, `bun:*`, `cloudflare:*`, `deno:*`, `virtual:*`, `electron`, and `vscode`).
 */
export function isBuiltinModule(
  specifier: string,
  options?: { includeVscodeBuiltin?: boolean }
): boolean {
  if (!specifier) {
    return false;
  }
  if (specifier.startsWith("\0")) {
    return true;
  }
  const lower = specifier.toLowerCase();
  for (const prefix of BUILTIN_PROTOCOL_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return true;
    }
  }

  const clean = stripSpecifierQuery(specifier);
  const includeVscode = options?.includeVscodeBuiltin !== false;
  if (includeVscode && (clean === "vscode" || clean.startsWith("vscode/"))) {
    return true;
  }

  if (RUNTIME_BUILTIN_MODULES.has(clean)) {
    return true;
  }

  // Handle subpaths of built-in modules such as `fs/promises`, `stream/web`, `electron/renderer`.
  const slashIdx = clean.indexOf("/");
  if (slashIdx > 0) {
    const rootName = clean.slice(0, slashIdx);
    if (!rootName.startsWith("@") && RUNTIME_BUILTIN_MODULES.has(rootName)) {
      return true;
    }
  }

  return false;
}

/**
 * Extracts the canonical package name from an import specifier, preserving
 * scoped names (`@scope/pkg/sub` -> `@scope/pkg`) and non-ASCII Unicode
 * homograph characters (`rеact/jsx-runtime` -> `rеact`).
 */
export function extractPackageName(rawSpecifier: string): string {
  const clean = stripSpecifierQuery(rawSpecifier.trim());
  if (!clean) {
    return "";
  }

  for (const prefix of BUILTIN_PROTOCOL_PREFIXES) {
    if (clean.toLowerCase().startsWith(prefix)) {
      const rest = clean.slice(prefix.length);
      const slashIdx = rest.indexOf("/");
      return slashIdx === -1 ? clean : `${clean.slice(0, prefix.length)}${rest.slice(0, slashIdx)}`;
    }
  }

  if (clean.startsWith("@")) {
    const parts = clean.split("/");
    if (parts.length >= 2 && parts[0].length > 1 && parts[1].length > 0) {
      return `${parts[0]}/${parts[1]}`;
    }
    return clean;
  }

  const slashIdx = clean.indexOf("/");
  return slashIdx === -1 ? clean : clean.slice(0, slashIdx);
}

/**
 * Checks whether an import specifier refers to a local file, subpath import (`#...`),
 * URL, or configured/tsconfig path alias rather than an external package.
 */
export function isLocalSpecifier(
  specifier: string,
  pathAliases: readonly string[] = ["@/", "~"]
): boolean {
  const trimmed = specifier.trim();
  if (!trimmed) {
    return true;
  }

  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("\0")
  ) {
    return true;
  }

  // Scoped npm packages ALWAYS contain a slash (`@scope/pkg`). Bare `@alias` without `/` is a local alias.
  if (trimmed.startsWith("@") && !trimmed.includes("/")) {
    return true;
  }

  if (trimmed.startsWith("@/") || trimmed.startsWith("~")) {
    return true;
  }

  const lower = trimmed.toLowerCase();
  for (const prefix of LOCAL_URL_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return true;
    }
  }

  if (trimmed.startsWith("src/")) {
    return true;
  }

  for (const rawAlias of pathAliases) {
    const alias = rawAlias.trim();
    if (!alias || alias === "*" || alias === "/*") {
      continue;
    }
    if (alias.endsWith("/*")) {
      const prefix = alias.slice(0, -1); // keeps trailing `/`
      const exactBase = alias.slice(0, -2);
      if (
        (prefix && trimmed.startsWith(prefix)) ||
        (exactBase && trimmed === exactBase)
      ) {
        return true;
      }
    } else if (alias.endsWith("/")) {
      if (trimmed.startsWith(alias)) {
        return true;
      }
    } else if (alias === "~") {
      if (trimmed.startsWith("~")) {
        return true;
      }
    } else if (trimmed === alias || trimmed.startsWith(`${alias}/`)) {
      return true;
    }
  }

  return false;
}

/**
 * Extracts `compilerOptions.paths` keys from a `tsconfig.json` or `jsconfig.json`
 * string (supporting JSONC comments and trailing commas).
 */
export function extractTsConfigPathAliases(jsoncText: string): string[] {
  const stripped = stripJsonCommentsAndTrailingCommas(jsoncText);
  try {
    const parsed = JSON.parse(stripped) as {
      compilerOptions?: { paths?: Record<string, unknown> };
    };
    const pathsObj = parsed?.compilerOptions?.paths;
    if (!pathsObj || typeof pathsObj !== "object") {
      return [];
    }
    const aliases: string[] = [];
    for (const key of Object.keys(pathsObj)) {
      const trimmed = key.trim();
      if (!trimmed || trimmed === "*" || trimmed === "/*") {
        continue;
      }
      aliases.push(trimmed);
    }
    return aliases;
  } catch {
    return [];
  }
}

export function stripJsonCommentsAndTrailingCommas(input: string): string {
  let out = "";
  let i = 0;
  const len = input.length;
  let inString = false;

  while (i < len) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += input[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    // Line comment
    if (ch === "/" && input[i + 1] === "/") {
      i += 2;
      while (i < len && input[i] !== "\n" && input[i] !== "\r") {
        i++;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < len && !(input[i] === "*" && input[i + 1] === "/")) {
        if (input[i] === "\n" || input[i] === "\r") {
          out += input[i];
        }
        i++;
      }
      i += 2;
      continue;
    }

    // Trailing comma before `}` or `]` (accounting for intervening whitespace/comments)
    if (ch === ",") {
      let look = i + 1;
      while (look < len) {
        const lch = input[look];
        if (lch === " " || lch === "\t" || lch === "\n" || lch === "\r") {
          look++;
        } else if (lch === "/" && input[look + 1] === "/") {
          look += 2;
          while (look < len && input[look] !== "\n" && input[look] !== "\r") {
            look++;
          }
        } else if (lch === "/" && input[look + 1] === "*") {
          look += 2;
          while (look < len && !(input[look] === "*" && input[look + 1] === "/")) {
            look++;
          }
          look += 2;
        } else {
          break;
        }
      }
      if (input[look] === "}" || input[look] === "]") {
        i++;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

type TokenKind = "ident" | "string" | "template_nosub" | "punct";

interface Token {
  kind: TokenKind;
  value: string;
  start: number;
  end: number;
  line: number;
}

const REGEX_PRECEDING_PUNCT: ReadonlySet<string> = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "?",
  "!",
  "~",
  "&",
  "|",
  "^",
  "+",
  "-",
  "*",
  "%",
  "=>",
]);

const REGEX_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "of",
  "else",
  "do",
  "yield",
  "await",
]);

function isIdentStartCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 || // $
    code > 127
  );
}

function isIdentPartCode(code: number): boolean {
  return (
    isIdentStartCode(code) ||
    (code >= 48 && code <= 57) // 0-9
  );
}

function isAsciiAlphaNumOrUnderscore(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95
  );
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function decodeJsStringContent(rawInner: string): string {
  if (!rawInner.includes("\\")) {
    return rawInner;
  }
  let out = "";
  let i = 0;
  while (i < rawInner.length) {
    const ch = rawInner[i];
    if (ch !== "\\" || i + 1 >= rawInner.length) {
      out += ch;
      i++;
      continue;
    }
    const next = rawInner[i + 1];
    if (next === "u") {
      if (rawInner[i + 2] === "{") {
        const closeBrace = rawInner.indexOf("}", i + 3);
        if (closeBrace !== -1) {
          const hex = rawInner.slice(i + 3, closeBrace);
          const cp = Number.parseInt(hex, 16);
          if (!Number.isNaN(cp) && cp >= 0 && cp <= 0x10ffff) {
            out += String.fromCodePoint(cp);
            i = closeBrace + 1;
            continue;
          }
        }
      } else if (i + 6 <= rawInner.length) {
        const hex = rawInner.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 6;
          continue;
        }
      }
    } else if (next === "x" && i + 4 <= rawInner.length) {
      const hex = rawInner.slice(i + 2, i + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 4;
        continue;
      }
    } else if (next === "n") {
      out += "\n";
      i += 2;
      continue;
    } else if (next === "r") {
      out += "\r";
      i += 2;
      continue;
    } else if (next === "t") {
      out += "\t";
      i += 2;
      continue;
    } else {
      out += next;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function canStartRegexLiteral(prev: Token | undefined): boolean {
  if (!prev) {
    return true;
  }
  if (prev.kind === "punct") {
    return REGEX_PRECEDING_PUNCT.has(prev.value);
  }
  if (prev.kind === "ident") {
    return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  }
  return false;
}

/**
 * Lexical scanner for JS/JSX/TS/TSX/MJS/CJS/MTS/CTS that strips comments,
 * handles string literals, template literals (recursing into `${...}` expressions!),
 * and regex literals so imports inside comments/strings/templates are never matched.
 */
function tokenizeSource(source: string): Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  let i = 0;
  let line = 0;

  // Stack of brace depths for `${ ... }` template expressions.
  const templateBraceDepthStack: number[] = [];

  // Optional shebang at start of file (`#!/usr/bin/env node`)
  if (source.startsWith("#!")) {
    while (i < len && source.charCodeAt(i) !== 10) {
      i++;
    }
  }

  const scanTemplateContinuation = (openOffset: number, isInitialBacktick: boolean): void => {
    const contentStart = i;
    while (i < len) {
      const code = source.charCodeAt(i);
      if (code === 10 /* \n */) {
        line++;
        i++;
        continue;
      }
      if (code === 92 /* \ */) {
        if (i + 1 < len && source.charCodeAt(i + 1) === 10) {
          line++;
        }
        i += 2;
        continue;
      }
      if (code === 96 /* ` */) {
        const contentEnd = i;
        i++; // consume closing `
        if (isInitialBacktick) {
          tokens.push({
            kind: "template_nosub",
            value: decodeJsStringContent(source.slice(contentStart, contentEnd)),
            start: openOffset,
            end: i,
            line,
          });
        } else {
          tokens.push({
            kind: "punct",
            value: "`",
            start: contentEnd,
            end: i,
            line,
          });
        }
        return;
      }
      if (code === 36 /* $ */ && source.charCodeAt(i + 1) === 123 /* { */) {
        tokens.push({
          kind: "punct",
          value: "${",
          start: i,
          end: i + 2,
          line,
        });
        i += 2;
        templateBraceDepthStack.push(0);
        return;
      }
      i++;
    }
  };

  while (i < len) {
    const code = source.charCodeAt(i);

    // Whitespace
    if (code === 32 || code === 9 || code === 13 || code === 12 || code === 11) {
      i++;
      continue;
    }
    if (code === 10 /* \n */) {
      line++;
      i++;
      continue;
    }

    // Line comment `//...`
    if (code === 47 /* / */ && source.charCodeAt(i + 1) === 47 /* / */) {
      i += 2;
      while (i < len && source.charCodeAt(i) !== 10 && source.charCodeAt(i) !== 13) {
        i++;
      }
      continue;
    }

    // Block comment `/*...*/`
    if (code === 47 /* / */ && source.charCodeAt(i + 1) === 42 /* * */) {
      i += 2;
      while (i < len && !(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)) {
        if (source.charCodeAt(i) === 10) {
          line++;
        }
        i++;
      }
      i = Math.min(len, i + 2);
      continue;
    }

    // Single or double quoted string literal
    if (code === 39 /* ' */ || code === 34 /* " */) {
      // Guard against JSX prose contractions like `<div>Don't {require("pkg")}</div>`
      if (
        code === 39 &&
        i > 0 &&
        i + 1 < len &&
        isAsciiAlphaNumOrUnderscore(source.charCodeAt(i - 1)) &&
        isAsciiAlpha(source.charCodeAt(i + 1))
      ) {
        i++;
        continue;
      }

      const quoteCode = code;
      const start = i;
      const tokenLine = line;
      i++;
      const innerStart = i;
      let closed = false;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 92 /* \ */) {
          if (i + 1 < len && source.charCodeAt(i + 1) === 10) {
            line++;
          }
          i += 2;
          continue;
        }
        if (c === quoteCode) {
          const innerEnd = i;
          i++;
          tokens.push({
            kind: "string",
            value: decodeJsStringContent(source.slice(innerStart, innerEnd)),
            start,
            end: i,
            line: tokenLine,
          });
          closed = true;
          break;
        }
        // Unterminated string before newline: stop cleanly so live typing on one line doesn't break later lines
        if (c === 10 || c === 13) {
          break;
        }
        i++;
      }
      if (!closed) {
        tokens.push({
          kind: "punct",
          value: source[start],
          start,
          end: i,
          line: tokenLine,
        });
      }
      continue;
    }

    // Template literal `` `...` ``
    if (code === 96 /* ` */) {
      const openOffset = i;
      i++;
      scanTemplateContinuation(openOffset, true);
      continue;
    }

    // Regex literal `/.../flags`
    if (code === 47 /* / */ && canStartRegexLiteral(tokens[tokens.length - 1])) {
      let j = i + 1;
      let inCharClass = false;
      let validRegex = false;
      while (j < len) {
        const rc = source.charCodeAt(j);
        if (rc === 10 || rc === 13) {
          break;
        }
        if (rc === 92 /* \ */) {
          j += 2;
          continue;
        }
        if (rc === 91 /* [ */) {
          inCharClass = true;
          j++;
          continue;
        }
        if (rc === 93 /* ] */) {
          inCharClass = false;
          j++;
          continue;
        }
        if (rc === 47 /* / */ && !inCharClass) {
          validRegex = true;
          j++;
          while (j < len && isAsciiAlpha(source.charCodeAt(j))) {
            j++;
          }
          break;
        }
        j++;
      }
      if (validRegex) {
        // Emit a benign literal placeholder so subsequent `/` is treated as division, not another regex
        tokens.push({
          kind: "ident",
          value: "__regex__",
          start: i,
          end: j,
          line,
        });
        i = j;
        continue;
      }
    }

    // Numbers (consume so digits/dots in `1.5` don't confuse `.` checks)
    if (code >= 48 && code <= 57) {
      const start = i;
      i++;
      while (
        i < len &&
        (isIdentPartCode(source.charCodeAt(i)) || source.charCodeAt(i) === 46)
      ) {
        i++;
      }
      tokens.push({
        kind: "ident",
        value: source.slice(start, i),
        start,
        end: i,
        line,
      });
      continue;
    }

    // Identifiers & keywords (including Unicode identifiers)
    if (isIdentStartCode(code)) {
      const start = i;
      const tokenLine = line;
      i++;
      while (i < len && isIdentPartCode(source.charCodeAt(i))) {
        i++;
      }
      tokens.push({
        kind: "ident",
        value: source.slice(start, i),
        start,
        end: i,
        line: tokenLine,
      });
      continue;
    }

    // Template `${ ... }` brace tracking
    if (code === 123 /* { */) {
      if (templateBraceDepthStack.length > 0) {
        templateBraceDepthStack[templateBraceDepthStack.length - 1]++;
      }
      tokens.push({
        kind: "punct",
        value: "{",
        start: i,
        end: i + 1,
        line,
      });
      i++;
      continue;
    }

    if (code === 125 /* } */) {
      if (templateBraceDepthStack.length > 0) {
        const topDepth = templateBraceDepthStack[templateBraceDepthStack.length - 1];
        if (topDepth === 0) {
          templateBraceDepthStack.pop();
          const closeBraceOffset = i;
          tokens.push({
            kind: "punct",
            value: "}",
            start: closeBraceOffset,
            end: closeBraceOffset + 1,
            line,
          });
          i++;
          scanTemplateContinuation(closeBraceOffset, false);
          continue;
        }
        templateBraceDepthStack[templateBraceDepthStack.length - 1]--;
      }
      tokens.push({
        kind: "punct",
        value: "}",
        start: i,
        end: i + 1,
        line,
      });
      i++;
      continue;
    }

    // Multi-char punctuation of interest (`?.`, `=>`, `...`)
    if (code === 63 /* ? */ && source.charCodeAt(i + 1) === 46 /* . */) {
      tokens.push({
        kind: "punct",
        value: "?.",
        start: i,
        end: i + 2,
        line,
      });
      i += 2;
      continue;
    }
    if (code === 61 /* = */ && source.charCodeAt(i + 1) === 62 /* > */) {
      tokens.push({
        kind: "punct",
        value: "=>",
        start: i,
        end: i + 2,
        line,
      });
      i += 2;
      continue;
    }

    // Single-char punctuation
    tokens.push({
      kind: "punct",
      value: source[i],
      start: i,
      end: i + 1,
      line,
    });
    i++;
  }

  return tokens;
}

function isPropertyOrMethodContext(prev: Token | undefined): boolean {
  if (!prev) {
    return false;
  }
  if (prev.kind === "punct" && (prev.value === "." || prev.value === "?.")) {
    return true;
  }
  if (
    prev.kind === "ident" &&
    (prev.value === "function" || prev.value === "get" || prev.value === "set")
  ) {
    return true;
  }
  return false;
}

/**
 * Consumes optional `with { ... }` or `assert { ... }` import attributes and optional trailing `;`.
 * Returns the index of the last consumed token.
 */
function consumeImportTail(tokens: readonly Token[], specifierIdx: number): number {
  let endIdx = specifierIdx;
  const specifierToken = tokens[specifierIdx];
  const next = tokens[endIdx + 1];

  if (
    next &&
    next.kind === "ident" &&
    (next.value === "with" ||
      (next.value === "assert" && next.line === specifierToken.line)) &&
    tokens[endIdx + 2]?.kind === "punct" &&
    tokens[endIdx + 2]?.value === "{"
  ) {
    let cursor = endIdx + 3;
    let depth = 1;
    while (cursor < tokens.length && depth > 0) {
      if (tokens[cursor].kind === "punct") {
        if (tokens[cursor].value === "{") {
          depth++;
        } else if (tokens[cursor].value === "}") {
          depth--;
        }
      }
      cursor++;
    }
    if (depth === 0) {
      endIdx = cursor - 1;
    }
  }

  if (tokens[endIdx + 1]?.kind === "punct" && tokens[endIdx + 1]?.value === ";") {
    endIdx++;
  }

  return endIdx;
}

/**
 * Parses a `{ ... }` named import/export specifier block starting at `openBraceIdx`.
 * Returns `{ closeBraceIdx, allInlineType }` or `null` if malformed/unclosed.
 */
function parseNamedSpecifierBraces(
  tokens: readonly Token[],
  openBraceIdx: number
): { closeBraceIdx: number; allInlineType: boolean } | null {
  let cursor = openBraceIdx + 1;
  let specifierCount = 0;
  let inlineTypeCount = 0;

  while (cursor < tokens.length) {
    const tok = tokens[cursor];
    if (tok.kind === "punct" && tok.value === "}") {
      return {
        closeBraceIdx: cursor,
        allInlineType: specifierCount > 0 && specifierCount === inlineTypeCount,
      };
    }

    if (tok.kind === "punct" && tok.value === ",") {
      cursor++;
      continue;
    }

    // Disallow unexpected statement punctuation inside `{ ... }` so incomplete live-typed imports fail fast
    if (tok.kind === "punct") {
      return null;
    }

    // Guard against unclosed `{` followed on next line by a new `import ...` statement
    if (
      tok.kind === "ident" &&
      tok.value === "import" &&
      tokens[cursor + 1] &&
      !(tokens[cursor + 1].kind === "ident" && tokens[cursor + 1].value === "as") &&
      !(tokens[cursor + 1].kind === "punct" && (tokens[cursor + 1].value === "," || tokens[cursor + 1].value === "}"))
    ) {
      return null;
    }

    specifierCount++;
    let hasInlineType = false;

    // Check for inline `type` modifier: `type Foo`, `type Foo as Bar`, `type "foo" as Bar`
    // Note: `import { type } from "pkg"` or `import { type as t } from "pkg"` imports a value named `type`!
    if (tok.kind === "ident" && tok.value === "type") {
      const afterType = tokens[cursor + 1];
      const afterAfterType = tokens[cursor + 2];
      const isValueNamedType =
        !afterType ||
        (afterType.kind === "punct" && (afterType.value === "," || afterType.value === "}")) ||
        (afterType.kind === "ident" &&
          afterType.value === "as" &&
          !(afterAfterType?.kind === "ident" && afterAfterType.value === "as"));

      if (!isValueNamedType) {
        hasInlineType = true;
        cursor++; // advance to actual imported name
      }
    }

    // Consume imported specifier name (`ident` or ES2022 `string` export name)
    const importedTok = tokens[cursor];
    if (!importedTok || (importedTok.kind !== "ident" && importedTok.kind !== "string")) {
      return null;
    }
    cursor++;

    // Optional `as <binding>`
    if (tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "as") {
      cursor++;
      const aliasTok = tokens[cursor];
      if (!aliasTok || (aliasTok.kind !== "ident" && aliasTok.kind !== "string")) {
        return null;
      }
      cursor++;
    }

    if (hasInlineType) {
      inlineTypeCount++;
    }

    const sep = tokens[cursor];
    if (sep && sep.kind === "punct" && (sep.value === "," || sep.value === "}")) {
      continue;
    }
    return null;
  }

  return null;
}

/**
 * Extracts all external imports, re-exports, dynamic `import()`, and CommonJS `require()`
 * calls from JS/JSX/TS/TSX/MJS/CJS/MTS/CTS source code.
 */
export function parseImports(
  sourceText: string,
  options?: ParseImportsOptions
): ParsedImport[] {
  const pathAliases = options?.pathAliases ?? ["@/", "~"];
  const includeBuiltins = options?.includeBuiltins !== false;
  const includeVscodeBuiltin = options?.includeVscodeBuiltin !== false;
  const lineIndex = new LineIndex(sourceText);
  const tokens = tokenizeSource(sourceText);
  const results: ParsedImport[] = [];

  const maybePushImport = (
    specifierToken: Token,
    importType: ParsedImportType,
    isTypeOnly: boolean,
    statementStartOffset: number,
    statementEndOffset: number
  ): void => {
    const rawSpecifier = specifierToken.value;
    if (!rawSpecifier || isLocalSpecifier(rawSpecifier, pathAliases)) {
      return;
    }
    const builtin = isBuiltinModule(rawSpecifier, { includeVscodeBuiltin });
    if (builtin && !includeBuiltins) {
      return;
    }
    const packageName = extractPackageName(rawSpecifier);
    if (!packageName) {
      return;
    }

    const specifierStartOffset = specifierToken.start + 1;
    const specifierEndOffset = Math.max(specifierStartOffset, specifierToken.end - 1);

    results.push({
      rawSpecifier,
      packageName,
      importType,
      isTypeOnly,
      isBuiltin: builtin,
      statementStartOffset,
      statementEndOffset,
      specifierStartOffset,
      specifierEndOffset,
      statementLocation: lineIndex.offsetsToLocation(
        statementStartOffset,
        statementEndOffset
      ),
      specifierLocation: lineIndex.offsetsToLocation(
        specifierStartOffset,
        specifierEndOffset
      ),
    });
  };

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : undefined;

    // 1. `import ...` or `import(...)`
    if (tok.kind === "ident" && tok.value === "import" && !isPropertyOrMethodContext(prev)) {
      const next = tokens[i + 1];
      if (!next) {
        i++;
        continue;
      }

      // `import.meta` -> skip
      if (next.kind === "punct" && next.value === ".") {
        i += 2;
        continue;
      }

      // Dynamic `import("pkg")` or `import("pkg", { with: ... })`
      if (next.kind === "punct" && next.value === "(") {
        const argTok = tokens[i + 2];
        const afterArg = tokens[i + 3];
        if (
          argTok &&
          (argTok.kind === "string" || argTok.kind === "template_nosub") &&
          afterArg?.kind === "punct" &&
          (afterArg.value === ")" || afterArg.value === ",")
        ) {
          // Find matching `)` for dynamic import call
          let closeIdx = i + 3;
          let parenDepth = 1;
          while (closeIdx < tokens.length && parenDepth > 0) {
            if (tokens[closeIdx].kind === "punct") {
              if (tokens[closeIdx].value === "(") {
                parenDepth++;
              } else if (tokens[closeIdx].value === ")") {
                parenDepth--;
              }
            }
            if (parenDepth > 0) {
              closeIdx++;
            }
          }
          const endOffset =
            parenDepth === 0 && tokens[closeIdx]
              ? tokens[closeIdx].end
              : argTok.end;
          maybePushImport(argTok, "dynamic-import", false, tok.start, endOffset);
          i = i + 3;
          continue;
        }
        i += 2;
        continue;
      }

      // Side-effect `import "pkg"`
      if (next.kind === "string") {
        const endIdx = consumeImportTail(tokens, i + 1);
        maybePushImport(next, "import", false, tok.start, tokens[endIdx].end);
        i = endIdx + 1;
        continue;
      }

      // Static ES6/TS `import [type] ... from "pkg"` or `import [type] x = require("pkg")`
      let cursor = i + 1;
      let topLevelTypeOnly = false;

      if (tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "type") {
        const afterType = tokens[cursor + 1];
        const isDefaultNamedType =
          !afterType ||
          (afterType.kind === "ident" &&
            afterType.value === "from" &&
            tokens[cursor + 2]?.kind === "string") ||
          (afterType.kind === "punct" &&
            (afterType.value === "," || afterType.value === "="));

        if (!isDefaultNamedType) {
          topLevelTypeOnly = true;
          cursor++;
        }
      }

      // Check TS `import [type] foo = require("pkg")`
      if (
        tokens[cursor]?.kind === "ident" &&
        tokens[cursor + 1]?.kind === "punct" &&
        tokens[cursor + 1]?.value === "=" &&
        tokens[cursor + 2]?.kind === "ident" &&
        tokens[cursor + 2]?.value === "require" &&
        tokens[cursor + 3]?.kind === "punct" &&
        tokens[cursor + 3]?.value === "(" &&
        (tokens[cursor + 4]?.kind === "string" ||
          tokens[cursor + 4]?.kind === "template_nosub") &&
        tokens[cursor + 5]?.kind === "punct" &&
        tokens[cursor + 5]?.value === ")"
      ) {
        const reqStrTok = tokens[cursor + 4];
        let endIdx = cursor + 5;
        if (tokens[endIdx + 1]?.kind === "punct" && tokens[endIdx + 1]?.value === ";") {
          endIdx++;
        }
        maybePushImport(
          reqStrTok,
          "require",
          topLevelTypeOnly,
          tok.start,
          tokens[endIdx].end
        );
        i = endIdx + 1;
        continue;
      }

      // Parse import clause: default ident, `* as ns`, `{ ... }`, or `defaultIdent, { ... } / * as ns`
      let hasValueClause = false;
      let allNamedInlineType = false;
      let validClause = true;

      // Optional default import identifier (if not `{` or `*`)
      if (tokens[cursor]?.kind === "ident") {
        hasValueClause = !topLevelTypeOnly;
        cursor++;
        if (tokens[cursor]?.kind === "punct" && tokens[cursor]?.value === ",") {
          cursor++;
        }
      }

      // Optional namespace `* as ns` or named `{ ... }`
      if (tokens[cursor]?.kind === "punct" && tokens[cursor]?.value === "*") {
        cursor++;
        if (
          tokens[cursor]?.kind === "ident" &&
          tokens[cursor]?.value === "as" &&
          tokens[cursor + 1]?.kind === "ident"
        ) {
          hasValueClause = !topLevelTypeOnly;
          cursor += 2;
        } else {
          validClause = false;
        }
      } else if (tokens[cursor]?.kind === "punct" && tokens[cursor]?.value === "{") {
        const braceResult = parseNamedSpecifierBraces(tokens, cursor);
        if (braceResult) {
          cursor = braceResult.closeBraceIdx + 1;
          allNamedInlineType = braceResult.allInlineType;
          if (!braceResult.allInlineType && !topLevelTypeOnly) {
            hasValueClause = true;
          }
        } else {
          validClause = false;
        }
      }

      if (
        validClause &&
        tokens[cursor]?.kind === "ident" &&
        tokens[cursor]?.value === "from" &&
        tokens[cursor + 1]?.kind === "string"
      ) {
        const specTok = tokens[cursor + 1];
        const endIdx = consumeImportTail(tokens, cursor + 1);
        const isTypeOnly =
          topLevelTypeOnly || (!hasValueClause && allNamedInlineType);
        maybePushImport(specTok, "import", isTypeOnly, tok.start, tokens[endIdx].end);
        i = endIdx + 1;
        continue;
      }

      i++;
      continue;
    }

    // 2. Re-exports: `export [type] * [as ns] from "pkg"` and `export [type] { ... } from "pkg"`
    if (tok.kind === "ident" && tok.value === "export" && !isPropertyOrMethodContext(prev)) {
      let cursor = i + 1;
      let topLevelTypeOnly = false;

      if (
        tokens[cursor]?.kind === "ident" &&
        tokens[cursor]?.value === "type" &&
        tokens[cursor + 1]?.kind === "punct" &&
        (tokens[cursor + 1]?.value === "*" || tokens[cursor + 1]?.value === "{")
      ) {
        topLevelTypeOnly = true;
        cursor++;
      }

      if (tokens[cursor]?.kind === "punct" && tokens[cursor]?.value === "*") {
        cursor++;
        if (
          tokens[cursor]?.kind === "ident" &&
          tokens[cursor]?.value === "as" &&
          (tokens[cursor + 1]?.kind === "ident" || tokens[cursor + 1]?.kind === "string")
        ) {
          cursor += 2;
        }
        if (
          tokens[cursor]?.kind === "ident" &&
          tokens[cursor]?.value === "from" &&
          tokens[cursor + 1]?.kind === "string"
        ) {
          const specTok = tokens[cursor + 1];
          const endIdx = consumeImportTail(tokens, cursor + 1);
          maybePushImport(
            specTok,
            "export",
            topLevelTypeOnly,
            tok.start,
            tokens[endIdx].end
          );
          i = endIdx + 1;
          continue;
        }
      } else if (tokens[cursor]?.kind === "punct" && tokens[cursor]?.value === "{") {
        const braceResult = parseNamedSpecifierBraces(tokens, cursor);
        if (braceResult) {
          const afterBrace = braceResult.closeBraceIdx + 1;
          if (
            tokens[afterBrace]?.kind === "ident" &&
            tokens[afterBrace]?.value === "from" &&
            tokens[afterBrace + 1]?.kind === "string"
          ) {
            const specTok = tokens[afterBrace + 1];
            const endIdx = consumeImportTail(tokens, afterBrace + 1);
            const isTypeOnly = topLevelTypeOnly || braceResult.allInlineType;
            maybePushImport(
              specTok,
              "export",
              isTypeOnly,
              tok.start,
              tokens[endIdx].end
            );
            i = endIdx + 1;
            continue;
          }
        }
      }

      // Not a re-export from an external specifier; advance by 1 so inner expressions are visited
      i++;
      continue;
    }

    // 3. CommonJS `require("pkg")`
    if (tok.kind === "ident" && tok.value === "require" && !isPropertyOrMethodContext(prev)) {
      const openParen = tokens[i + 1];
      const specTok = tokens[i + 2];
      const closeParen = tokens[i + 3];
      const afterClose = tokens[i + 4];
      const isMethodDefinition =
        afterClose?.kind === "punct" && afterClose.value === "{";

      if (
        openParen?.kind === "punct" &&
        openParen.value === "(" &&
        specTok &&
        (specTok.kind === "string" || specTok.kind === "template_nosub") &&
        closeParen?.kind === "punct" &&
        closeParen.value === ")" &&
        !isMethodDefinition
      ) {
        maybePushImport(specTok, "require", false, tok.start, closeParen.end);
        i += 4;
        continue;
      }
    }

    i++;
  }

  return results;
}

interface JsonStringToken {
  value: string;
  start: number;
  end: number;
}

const NON_REGISTRY_VERSION_PREFIXES: readonly string[] = [
  "workspace:",
  "file:",
  "link:",
  "portal:",
  "git+",
  "git:",
  "github:",
  "gitlab:",
  "bitbucket:",
  "http://",
  "https://",
];

function resolveNpmAliasSpecifier(
  depKey: string,
  versionSpec: string
): { targetPackage: string; shouldSkip: boolean } {
  const trimmedVer = versionSpec.trim();
  const lowerVer = trimmedVer.toLowerCase();

  for (const prefix of NON_REGISTRY_VERSION_PREFIXES) {
    if (lowerVer.startsWith(prefix)) {
      return { targetPackage: depKey, shouldSkip: true };
    }
  }

  // Handle npm alias syntax: `"my-alias": "npm:@scope/real-pkg@^1.0.0"` or `"npm:real-pkg"`
  if (lowerVer.startsWith("npm:")) {
    const rest = trimmedVer.slice(4).trim();
    if (!rest) {
      return { targetPackage: depKey, shouldSkip: false };
    }
    if (rest.startsWith("@")) {
      const secondAt = rest.indexOf("@", 1);
      const pkg = secondAt === -1 ? rest : rest.slice(0, secondAt);
      return { targetPackage: pkg || depKey, shouldSkip: false };
    }
    const atIdx = rest.indexOf("@");
    const pkg = atIdx === -1 ? rest : rest.slice(0, atIdx);
    return { targetPackage: pkg || depKey, shouldSkip: false };
  }

  // Local path references without `file:` prefix (e.g. `"./local-pkg"` or `"../foo"`)
  if (
    trimmedVer.startsWith("./") ||
    trimmedVer.startsWith("../") ||
    trimmedVer.startsWith("/")
  ) {
    return { targetPackage: depKey, shouldSkip: true };
  }

  return { targetPackage: depKey, shouldSkip: false };
}

/**
 * Extracts dependencies with exact character offsets and 0-indexed line/column ranges
 * from `dependencies`, `devDependencies`, `peerDependencies`, and `optionalDependencies`
 * in a `package.json` document.
 */
export function parsePackageJsonDependencies(jsonText: string): ParsedImport[] {
  const results: ParsedImport[] = [];
  const lineIndex = new LineIndex(jsonText);
  const len = jsonText.length;
  let i = 0;

  const skipWhitespaceAndComments = (): void => {
    while (i < len) {
      const ch = jsonText[i];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        i++;
      } else if (ch === "/" && jsonText[i + 1] === "/") {
        i += 2;
        while (i < len && jsonText[i] !== "\n" && jsonText[i] !== "\r") {
          i++;
        }
      } else if (ch === "/" && jsonText[i + 1] === "*") {
        i += 2;
        while (i < len && !(jsonText[i] === "*" && jsonText[i + 1] === "/")) {
          i++;
        }
        i = Math.min(len, i + 2);
      } else {
        break;
      }
    }
  };

  const readJsonString = (): JsonStringToken | null => {
    if (jsonText[i] !== '"') {
      return null;
    }
    const start = i;
    i++;
    const innerStart = i;
    while (i < len) {
      const ch = jsonText[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        const innerEnd = i;
        i++;
        const rawSlice = jsonText.slice(start, i);
        let parsedVal: string;
        try {
          parsedVal = JSON.parse(rawSlice) as string;
        } catch {
          parsedVal = decodeJsStringContent(jsonText.slice(innerStart, innerEnd));
        }
        return { value: parsedVal, start, end: i };
      }
      if (ch === "\n" || ch === "\r") {
        return null;
      }
      i++;
    }
    return null;
  };

  const skipJsonValue = (): void => {
    skipWhitespaceAndComments();
    if (i >= len) {
      return;
    }
    const ch = jsonText[i];
    if (ch === '"') {
      readJsonString();
      return;
    }
    if (ch === "{") {
      i++;
      let depth = 1;
      while (i < len && depth > 0) {
        skipWhitespaceAndComments();
        if (jsonText[i] === '"') {
          readJsonString();
        } else if (jsonText[i] === "{") {
          depth++;
          i++;
        } else if (jsonText[i] === "}") {
          depth--;
          i++;
        } else {
          i++;
        }
      }
      return;
    }
    if (ch === "[") {
      i++;
      let depth = 1;
      while (i < len && depth > 0) {
        skipWhitespaceAndComments();
        if (jsonText[i] === '"') {
          readJsonString();
        } else if (jsonText[i] === "[") {
          depth++;
          i++;
        } else if (jsonText[i] === "]") {
          depth--;
          i++;
        } else {
          i++;
        }
      }
      return;
    }
    // Primitive (`true`, `false`, `null`, number)
    while (
      i < len &&
      jsonText[i] !== "," &&
      jsonText[i] !== "}" &&
      jsonText[i] !== "]" &&
      jsonText[i] !== " " &&
      jsonText[i] !== "\t" &&
      jsonText[i] !== "\n" &&
      jsonText[i] !== "\r"
    ) {
      i++;
    }
  };

  const parseDependencyObject = (group: DependencyGroup): void => {
    skipWhitespaceAndComments();
    if (jsonText[i] !== "{") {
      skipJsonValue();
      return;
    }
    i++; // consume `{`

    while (i < len) {
      skipWhitespaceAndComments();
      if (jsonText[i] === "}") {
        i++;
        return;
      }
      if (jsonText[i] === ",") {
        i++;
        continue;
      }

      const keyTok = readJsonString();
      if (!keyTok) {
        i++;
        continue;
      }

      skipWhitespaceAndComments();
      if (jsonText[i] !== ":") {
        continue;
      }
      i++; // consume `:`

      skipWhitespaceAndComments();
      if (jsonText[i] === '"') {
        const valTok = readJsonString();
        if (valTok && keyTok.value.trim()) {
          const { targetPackage, shouldSkip } = resolveNpmAliasSpecifier(
            keyTok.value,
            valTok.value
          );
          if (!shouldSkip) {
            // rawSpecifier always mirrors the key text at specifierLocation; for
            // `npm:` aliases packageName resolves to the real registry package.
            const rawSpecifier = keyTok.value;
            const packageName = extractPackageName(targetPackage);
            if (packageName) {
              const specifierStartOffset = keyTok.start + 1;
              const specifierEndOffset = Math.max(
                specifierStartOffset,
                keyTok.end - 1
              );
              const statementStartOffset = keyTok.start;
              const statementEndOffset = valTok.end;

              results.push({
                rawSpecifier,
                packageName,
                importType: "package-json",
                isTypeOnly: keyTok.value.startsWith("@types/"),
                isBuiltin: false,
                statementStartOffset,
                statementEndOffset,
                specifierStartOffset,
                specifierEndOffset,
                statementLocation: lineIndex.offsetsToLocation(
                  statementStartOffset,
                  statementEndOffset
                ),
                specifierLocation: lineIndex.offsetsToLocation(
                  specifierStartOffset,
                  specifierEndOffset
                ),
                dependencyGroup: group,
                versionRange: valTok.value,
              });
            }
          }
        }
      } else {
        skipJsonValue();
      }

      skipWhitespaceAndComments();
      if (jsonText[i] === ",") {
        i++;
      }
    }
  };

  skipWhitespaceAndComments();
  if (jsonText[i] !== "{") {
    return results;
  }
  i++; // consume top-level `{`

  while (i < len) {
    skipWhitespaceAndComments();
    if (jsonText[i] === "}") {
      break;
    }
    if (jsonText[i] === ",") {
      i++;
      continue;
    }

    const topKey = readJsonString();
    if (!topKey) {
      i++;
      continue;
    }

    skipWhitespaceAndComments();
    if (jsonText[i] !== ":") {
      continue;
    }
    i++; // consume `:`

    if (DEPENDENCY_SECTIONS.has(topKey.value)) {
      parseDependencyObject(topKey.value as DependencyGroup);
    } else {
      skipJsonValue();
    }

    skipWhitespaceAndComments();
    if (jsonText[i] === ",") {
      i++;
    }
  }

  return results;
}
