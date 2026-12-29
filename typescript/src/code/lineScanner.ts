// Line-based structure extraction for Python, which the TypeScript compiler API
// cannot parse. (Rust has `rustScanner`; Swift and Kotlin have `typedScanner`.)
//
// Deliberately NOT byte-parity with the Swift engine, and the code track is not
// gated for equality the way the doc track is: Python goes through a real AST
// there (a `python3` subprocess); here it is line-based, so nested and
// conditionally-defined symbols are missed. A Node plugin cannot assume a Python
// toolchain. The other languages are read more closely here than there.
//
// What IS guaranteed is the shape: file nodes carry `source_file`, symbol nodes
// hang off their file by `contains`, and imports become `imports` edges — so a
// graph from either engine merges and renders identically.

import { readFileSync } from "node:fs";
import { extname } from "node:path";

/** Extension → language, for the languages this scanner owns. */
const LANGUAGE_BY_EXT: Record<string, string> = {
  ".py": "python",
};

export const LINE_SCANNED_EXTS = new Set(Object.keys(LANGUAGE_BY_EXT));

export function lineScannedLanguage(path: string): string | null {
  return LANGUAGE_BY_EXT[extname(path).toLowerCase()] ?? null;
}

export interface LineSymbol {
  name: string;
  /** Language-level kind (`function`, `class`, `struct`, …) — carried as
   *  `symbolKind` metadata, mirroring the Swift engine. */
  kind: string;
  line: number;
  declaration: string;
}

/**
 * Number of lines in a file, counted like `wc -l` plus one for an unterminated
 * last line, so an empty file is 0. Used for the `loc` metadata of file nodes,
 * which the refactoring loop reads to find files that are too long.
 */
export function countLines(text: string): number {
  if (text === "") return 0;
  const newlines = text.split("\n").length - 1;
  return text.endsWith("\n") ? newlines : newlines + 1;
}

export interface LineFileStructure {
  language: string;
  /** Line count of the file (`countLines`), carried as the file node's `loc`. */
  loc: number;
  imports: string[];
  symbols: LineSymbol[];
  /** Python only: each call made inside a `def` body, as (enclosing def name, called name). */
  calls: LineCall[];
  /** Python only: what the file's imports bind. */
  bindings: PythonBindings;
}

export interface LineCall {
  from: string;
  name: string;
  /** What stands before the dot: `utils` in `utils.money()`, `?` for the result of an expression. */
  receiver?: string;
}

export interface PythonBindings {
  /** Local name → the module, and the name in it (null when the local name is the module itself). */
  names: Map<string, { module: string; name: string | null }>;
  /** `from m import *`. */
  stars: string[];
}

/** First identifier following `keyword `, or null. */
function nameAfter(trimmed: string, keyword: string): string | null {
  const marker = keyword + " ";
  const at = trimmed.indexOf(marker);
  if (at === -1) return null;
  const rest = trimmed.slice(at + marker.length);
  const match = /^[\p{L}\p{N}_]+/u.exec(rest);
  return match ? match[0]! : null;
}

/** Extract a defined symbol from one line, or null. */
export function symbolFromLine(line: string, language: string): LineSymbol | null {
  const trimmed = line.trim();
  const make = (name: string, kind: string): LineSymbol => ({
    name, kind, line: 0, declaration: trimmed,
  });

  switch (language) {
    case "python": {
      // Line-based: `def`/`async def`/`class` at any indentation. The Swift
      // engine uses a real AST here, so it also sees symbols this misses
      // (conditional or dynamically-built definitions).
      if (/^(async\s+)?def\s/.test(trimmed)) {
        const n = nameAfter(trimmed, "def");
        if (n) return make(n, "function");
      }
      const cls = nameAfter(trimmed, "class");
      if (cls && trimmed.startsWith("class ")) {
        // Python signatures end at `(` or `:`, not `{`.
        return { name: cls, kind: "class", line: 0,
                 declaration: (trimmed.split(":")[0] ?? trimmed).trim() };
      }
      return null;
    }
    default:
      return null;
  }
}

/** Extract an imported module specifier from one line, or null. */
export function importFromLine(line: string, language: string): string | null {
  const trimmed = line.trim();
  switch (language) {
    case "python": {
      // `import a.b`, `import a as b`, `from a.b import c`
      const from = /^from\s+([\w.]+)\s+import\s/.exec(trimmed);
      if (from) return from[1]!;
      const plain = /^import\s+([\w.]+)/.exec(trimmed);
      if (plain) return plain[1]!;
      return null;
    }
    default:
      return null;
  }
}

/** Read and extract one file. Unreadable files yield null rather than throwing:
 *  a scan must not abort because one file is missing or binary. */
export function scanFileByLines(absPath: string): LineFileStructure | null {
  const language = lineScannedLanguage(absPath);
  if (!language) return null;
  let text: string;
  try {
    text = readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
  const lines = text.split("\n");
  const imports: string[] = [];
  const symbols: LineSymbol[] = [];
  const seenImports = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const imported = importFromLine(line, language);
    if (imported && !seenImports.has(imported)) {
      seenImports.add(imported);
      imports.push(imported);
      continue;
    }
    const symbol = symbolFromLine(line, language);
    if (symbol) symbols.push({ ...symbol, line: i + 1 });
  }
  return { language, loc: countLines(text), imports, symbols,
           calls: language === "python" ? pythonCalls(lines) : [],
           bindings: language === "python" ? pythonBindings(lines) : { names: new Map(), stars: [] } };
}

/** The names a Python file's imports bind, including `from m import (a,\n  b as c)` over several lines. */
export function pythonBindings(lines: readonly string[]): PythonBindings {
  const out: PythonBindings = { names: new Map(), stars: [] };
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*(from|import)\s/.test(lines[i]!)) continue;
    let line = pythonCode(lines[i]!).trim();
    while (i + 1 < lines.length && ((line.includes("(") && !line.includes(")")) || line.endsWith("\\"))) {
      line = `${line.replace(/\\$/, "")} ${pythonCode(lines[++i]!).trim()}`;
    }
    const from = /^from\s+([\w.]+)\s+import\s+(.+)$/.exec(line);
    const list = (from ? from[2]! : line.replace(/^import\s+/, "")).replace(/[()]/g, "").split(";")[0]!.split(",");
    for (const item of list) {
      const [name = "", alias] = item.trim().split(/\s+as\s+/);
      if (!name) continue;
      if (from && name === "*") out.stars.push(from[1]!);
      else if (from) out.names.set(alias ?? name, { module: from[1]!, name });
      else out.names.set(alias ?? name, { module: name, name: null });
    }
  }
  return out;
}

const PY_KEYWORDS = new Set([
  "if", "elif", "while", "for", "return", "and", "or", "not", "in", "is", "with", "assert",
  "yield", "await", "lambda", "del", "raise", "except", "print",
]);

/** A Python line with its string literals and trailing comment removed, so `"f(x)"` and `# g()` are not calls. */
function pythonCode(line: string): string {
  // A backslash is only ever an escape here: with two ways to consume it the match time doubled every two backslashes.
  return line.replace(/(['"])(?:\\.|(?!\1)[^\\])*\1/g, '""').split("#")[0]!;
}

/**
 * Calls inside each `def` body, by indentation: a line belongs to the innermost `def` whose header is less indented.
 * `mod.f(` records `f` with its receiver `mod`; the graph builder keeps only calls it can follow to a symbol of the
 * scanned tree. Module-level calls have no enclosing symbol and are skipped.
 * Line-based limits: a call inside a multi-line string, or a string spanning lines, can be misread.
 */
export function pythonCalls(lines: readonly string[]): LineCall[] {
  const out: LineCall[] = [];
  const seen = new Set<string>();
  const stack: Array<{ indent: number; name: string }> = [];
  for (const raw of lines) {
    const code = pythonCode(raw);
    if (code.trim() === "") continue;
    const indent = code.length - code.trimStart().length;
    while (stack.length > 0 && indent <= stack[stack.length - 1]!.indent) stack.pop();
    const header = /^(?:async\s+)?def\s+([\p{L}\p{N}_]+)/u.exec(code.trimStart());
    if (header) {
      stack.push({ indent, name: header[1]! });
      continue;
    }
    if (/^class\s/.test(code.trimStart())) {
      stack.push({ indent, name: "" }); // a class body is not a call site of its own
      continue;
    }
    const enclosing = [...stack].reverse().find((f) => f.name !== "")?.name;
    if (!enclosing) continue;
    for (const m of code.matchAll(/(?<![\p{L}\p{N}_])((?:[\p{L}_][\p{L}\p{N}_]*\.)*)([\p{L}_][\p{L}\p{N}_]*)\s*\(/gu)) {
      const name = m[2]!;
      const receiver = code[m.index! - 1] === "." ? "?" : m[1]!.slice(0, -1);
      const key = `${enclosing}\u0000${receiver}\u0000${name}`;
      if (PY_KEYWORDS.has(name) || (!receiver && name === enclosing) || seen.has(key)) continue;
      seen.add(key);
      out.push(receiver ? { from: enclosing, name, receiver } : { from: enclosing, name });
    }
  }
  return out;
}
