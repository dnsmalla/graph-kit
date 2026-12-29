// Rust source → symbols, `use` paths and calls, without a Rust toolchain. Comments and strings are blanked first, then
// one pass over the tokens follows the braces, so a symbol knows its `impl` and a call knows its function.
//
// Limits: a name made by a macro is not seen, and a method call on a value (`x.run()`) has no link, because the type of
// `x` is not known; `self.run()`, `Type::run()` and `module::run()` are followed.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { countLines } from "./lineScanner.js";

export interface RustSymbol {
  /** `name`, or `Type.name` for a function of an `impl` or a trait. */
  name: string;
  kind: "function" | "method" | "struct" | "enum" | "union" | "trait";
  /** The `impl`/trait type of a method. */
  parent: string | null;
  line: number;
}

/** `use a::b::c as d` → local `d`, path [a,b,c]; a glob has local `*` and the path before it. */
export interface RustUse {
  local: string;
  path: string[];
}

export interface RustFile {
  loc: number;
  symbols: RustSymbol[];
  uses: RustUse[];
  /** `mod name;`, with the file of a `#[path = "…"]` when it has one. */
  modules: Array<{ name: string; path: string | null }>;
  /** `impl Trait for Type`, as the paths written. */
  impls: Array<{ type: string; trait: string[] }>;
  calls: Array<{ from: string; path: string[]; self: boolean }>;
}

/** The text with comments, strings and character literals replaced by spaces; length and line breaks are kept. */
export function rustCode(text: string): string {
  const out: string[] = [];
  let last = 0;
  // A lifetime ('a) has no closing quote; a raw string ends at its own number of hashes.
  const skip = /\/\/[^\n]*|\/\*|\b(?:br|cr|r)(#*)"|(?:\bb)?'(?:\\(?:u\{[^}]*\}|x..|[^])|[^\\'\n])'|"/gu;
  for (let m = skip.exec(text); m; m = skip.exec(text)) {
    let end = m.index + m[0].length;
    if (m[0] === "/*") {
      for (let depth = 1; depth > 0 && end < text.length;) {
        if (text.startsWith("*/", end)) { depth--; end += 2; }
        else if (text.startsWith("/*", end)) { depth++; end += 2; }
        else end++;
      }
    } else if (m[1] !== undefined) {
      const close = text.indexOf(`"${m[1]}`, end);
      end = close < 0 ? text.length : close + 1 + m[1].length;
    } else if (m[0].endsWith('"')) {
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      end = Math.min(end + 1, text.length);
    }
    out.push(text.slice(last, m.index), text.slice(m.index, end).replace(/[^\n]/g, " "));
    last = end;
    skip.lastIndex = end;
  }
  out.push(text.slice(last));
  return out.join("");
}

/** The leaves of a `use` tree: `a::{b, c as d, e::*}`. */
export function useLeaves(tree: string): RustUse[] {
  const out: RustUse[] = [];
  const walk = (part: string, prefix: string[]): void => {
    const brace = part.indexOf("{");
    if (brace >= 0) {
      const head = [...prefix, ...part.slice(0, brace).split("::").map((s) => s.trim()).filter(Boolean)];
      const body = part.slice(brace + 1, part.lastIndexOf("}"));
      let depth = 0;
      let from = 0;
      for (let i = 0; i <= body.length; i++) {
        if (body[i] === "{") depth++;
        else if (body[i] === "}") depth--;
        else if (i === body.length || (body[i] === "," && depth === 0)) {
          if (body.slice(from, i).trim()) walk(body.slice(from, i), head);
          from = i + 1;
        }
      }
      return;
    }
    const [path = "", alias] = part.split(/\sas\s/).map((s) => s.trim());
    const segments = [...prefix, ...path.split("::").map((s) => s.trim()).filter(Boolean)];
    const name = segments[segments.length - 1];
    if (!name) return;
    if (name === "*") out.push({ local: "*", path: segments.slice(0, -1) });
    else if (name === "self") out.push({ local: alias ?? segments[segments.length - 2] ?? "self", path: segments.slice(0, -1) });
    else out.push({ local: alias ?? name, path: segments });
  };
  walk(tree, []);
  return out;
}

const NOT_CALLS = new Set(["if", "while", "match", "for", "return", "in", "loop", "let", "move", "as", "fn", "where", "impl", "dyn", "ref", "mut", "else", "unsafe", "async", "await", "pub", "crate", "super"]);

/** The last name of a type path, generics and references dropped: `&'a mut a::B<T>` → `B`. */
function typeName(text: string): string | null {
  let depth = 0;
  let flat = "";
  for (const c of text) {
    if (c === "<") depth++;
    else if (c === ">") depth--;
    else if (depth === 0) flat += c;
  }
  const words = flat.replace(/'\w+/g, "").match(/[A-Za-z_]\w*(?:\s*::\s*[A-Za-z_]\w*)*/g)?.filter((w) => w !== "mut" && w !== "dyn");
  return words?.[0]?.split("::").pop()?.trim() ?? null;
}

interface Block {
  /** What the braces belong to: calls inside go to the nearest `fn`. */
  fn: string | null;
  type: string | null;
  test: boolean;
}

export function scanRust(text: string): RustFile {
  const code = rustCode(text);
  const file: RustFile = { loc: countLines(text), symbols: [], uses: [], modules: [], impls: [], calls: [] };
  const lineStarts = [0];
  for (let i = code.indexOf("\n"); i >= 0; i = code.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const lineAt = (at: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid]! <= at) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
  const stack: Block[] = [];
  const top = (): Block => stack[stack.length - 1] ?? { fn: null, type: null, test: false };
  // The item whose `{` has not come yet; a `;` or `}` before it (a trait method, `struct X;`) ends it.
  let pending: Block | null = null;
  let parens = 0; // `;` inside `[u8; 4]` does not end a signature
  let attributes = "";
  const seenCalls = new Set<string>();
  const token = /#!?\s*\[|\buse\s+([^;]+);|\bmacro_rules\s*!|\bimpl\b|\bmod\s+(\w+)|\bfn\s+(\w+)|\b(struct|enum|union|trait)\s+([A-Za-z_]\w*)|[{}();[\]]|(\.\s*)?\b((?:[A-Za-z_]\w*\s*::\s*(?:<[^<>()]*(?:<[^<>()]*>[^<>()]*)*>\s*::\s*)?)*[A-Za-z_]\w*)\s*(?:::\s*<[^()]*?>\s*)?(?=\()/g;
  for (let m = token.exec(code); m; m = token.exec(code)) {
    const at = m.index;
    const t = m[0];
    const attribute = /^#!?\s*\[/.test(t);
    if (attribute) {
      let depth = 1;
      let end = at + t.length;
      while (end < code.length && depth > 0) { if (code[end] === "[") depth++; else if (code[end] === "]") depth--; end++; }
      attributes += text.slice(at, end); // the real text: the path in #[path = "x.rs"] is a string
      token.lastIndex = end;
      continue;
    }
    const isTest = /#\s*\[\s*(?:cfg\s*\(\s*(?:all\s*\(\s*)?test\b|(?:\w+::)*test\b)/.test(attributes);
    const inTest = top().test || isTest;
    if (m[1] !== undefined) {
      if (!inTest) file.uses.push(...useLeaves(m[1]));
      attributes = "";
    } else if (m[2]) {
      const inline = /^\s*\{/.test(code.slice(token.lastIndex, token.lastIndex + 200));
      if (inline) pending = { fn: null, type: null, test: inTest };
      else if (!isTest) file.modules.push({ name: m[2], path: /\bpath\s*=\s*"([^"]+)"/.exec(attributes)?.[1] ?? null });
      attributes = "";
    } else if (m[3]) {
      const { fn, type } = top();
      const name = type ? `${type}.${m[3]}` : m[3];
      // A function inside a function has no node: its calls belong to the outer one. Tests are not the project's symbols.
      if (fn === null && !inTest) file.symbols.push({ name, kind: type ? "method" : "function", parent: type, line: lineAt(at) });
      pending = { fn: fn ?? name, type, test: inTest };
      parens = 0;
      attributes = "";
    } else if (m[4]) {
      const name = m[5]!;
      const kind = m[4] as "struct" | "enum" | "union" | "trait";
      if (top().fn === null && !inTest) file.symbols.push({ name, kind, parent: null, line: lineAt(at) });
      pending = { fn: top().fn, type: kind === "trait" ? name : null, test: inTest };
      parens = 0;
      attributes = "";
    } else if (t === "impl") {
      // `impl` in a signature (`-> impl Fn()`) is a type, not a block.
      if (pending !== null || parens > 0 || top().fn !== null) continue;
      const open = code.indexOf("{", at);
      if (open < 0) break;
      const head = code.slice(at + 4, open).split(/\bwhere\b/)[0]!;
      const generics = /^\s*</.test(head) ? skipGenerics(head) : head;
      const split = generics.split(/\sfor\s(?!\s*<)/);
      const type = typeName(split[split.length - 1]!);
      if (type && split.length > 1 && !inTest) {
        const trait = split[0]!.replace(/<[^]*$/, "").split("::").map((s) => s.trim().replace(/^!/, "")).filter(Boolean);
        if (trait.length > 0) file.impls.push({ type, trait });
      }
      pending = { fn: null, type, test: inTest };
      token.lastIndex = open;
      attributes = "";
    } else if (t.startsWith("macro_rules")) {
      pending = { fn: null, type: null, test: true }; // patterns, not code
    } else if (t === "{") {
      stack.push(pending ?? { ...top() });
      pending = null;
      parens = 0;
      attributes = "";
    } else if (t === "}") {
      stack.pop();
      pending = null;
      attributes = "";
    } else if (t === "(" || t === "[") parens++;
    else if (t === ")" || t === "]") parens = Math.max(0, parens - 1);
    else if (t === ";") {
      if (parens === 0) pending = null;
      attributes = "";
    } else if (m[7]) {
      const { fn, test } = top();
      if (fn === null || test) continue;
      const path = m[7].replace(/<[^]*?>+/g, "").split("::").map((s) => s.trim()).filter(Boolean);
      const name = path[path.length - 1]!;
      if (NOT_CALLS.has(name)) continue;
      const receiver = m[6] !== undefined || /\.\s*$/.test(code.slice(Math.max(0, at - 8), at));
      const self = receiver && /(?:^|[^\w.])self\s*\.?\s*$/.test(code.slice(Math.max(0, at - 24), at));
      if (receiver && !self) continue;
      const type = top().type;
      const full = self || path[0] === "Self" ? (type ? [type, ...(self ? path : path.slice(1))] : null) : path;
      if (!full) continue;
      const key = `${fn}\0${full.join("::")}`;
      if (seenCalls.has(key)) continue;
      seenCalls.add(key);
      file.calls.push({ from: fn, path: full, self });
    }
  }
  return file;
}

function skipGenerics(head: string): string {
  let depth = 0;
  for (let i = 0; i < head.length; i++) {
    if (head[i] === "<") depth++;
    else if (head[i] === ">" && head[i - 1] !== "-" && --depth === 0) return head.slice(i + 1);
  }
  return head;
}

/** What a path names: a file (a module), or a symbol of one. */
type Target = { file: string; symbol: string | null };

/** Follows module paths between the scanned Rust files, by the language's file rules. */
export class RustResolver {
  private byDir = new Map<string, string | null>(); // folder → the crate root file above it
  private crates = new Map<string, string>(); // crate name in code → its lib.rs
  private parents = new Map<string, string>(); // a module's file → the file that declares it
  // Also what stops a cycle of glob re-exports: a path being resolved counts as not found.
  private known = new Map<string, Target | null>();

  constructor(private root: string, private files: ReadonlyMap<string, RustFile>, private hasNode: (id: string) => boolean) {
    for (const rel of files.keys()) {
      const lib = this.crateRoot(rel);
      const manifest = lib && this.manifestOf(lib);
      if (!lib || !manifest || !lib.endsWith("lib.rs")) continue;
      this.crates.set(manifest, lib);
    }
    for (const [rel, facts] of files) {
      for (const m of facts.modules) {
        const child = this.child(rel, m.name);
        if (child && child !== rel) this.parents.set(child, rel);
      }
    }
  }

  /** The crate's name as code writes it, from the Cargo.toml above its `src`. */
  private manifestOf(lib: string): string | null {
    const path = join(this.root, dirname(dirname(lib)), "Cargo.toml");
    if (!existsSync(path)) return null;
    try {
      const toml = readFileSync(path, "utf8");
      const section = (name: string) => new RegExp(`^\\[${name}\\]([^]*?)(?=^\\[|(?![^]))`, "m").exec(toml)?.[1] ?? "";
      const name = /^\s*name\s*=\s*"([^"]+)"/m;
      return (name.exec(section("lib")) ?? name.exec(section("package")))?.[1]?.replace(/-/g, "_") ?? null;
    } catch {
      return null;
    }
  }

  private crateRoot(rel: string): string | null {
    const start = dirname(rel);
    const known = this.byDir.get(start);
    if (known !== undefined) return known;
    let found: string | null = null;
    for (let dir = start; ; dir = dirname(dir)) {
      found = ["lib.rs", "main.rs"].map((f) => join(dir, f)).find((f) => this.files.has(f)) ?? null;
      if (found || dir === "." || dir === dirname(dir)) break;
    }
    this.byDir.set(start, found);
    return found;
  }

  /** The file of `mod name` declared in `rel`, or null. */
  child(rel: string, name: string): string | null {
    const dir = dirname(rel);
    const file = rel.slice(rel.lastIndexOf("/") + 1);
    const declared = this.files.get(rel)?.modules.find((m) => m.name === name);
    if (declared?.path) {
      const at = join(dir, declared.path);
      if (this.files.has(at)) return at;
    }
    // `a/mod.rs`, `lib.rs` and `main.rs` keep their modules beside them; `a.rs` keeps them in `a/`.
    const home = ["mod.rs", "lib.rs", "main.rs"].includes(file) ? dir : join(dir, file.replace(/\.rs$/, ""));
    return [join(home, `${name}.rs`), join(home, name, "mod.rs")].find((f) => this.files.has(f)) ?? null;
  }

  /** What `path` names when written in `rel`; null for the standard library, a package or a name not found. */
  resolve(rel: string, path: readonly string[]): Target | null {
    const [first = "", ...rest] = path;
    if (first === "self") return this.inside(rel, rest);
    if (first === "crate" || first === "super") {
      const at = first === "crate" ? this.crateRoot(rel) : this.parents.get(rel);
      return at ? this.inside(at, rest) : null;
    }
    const lib = this.crates.get(first);
    return this.inside(rel, path) ?? (lib ? this.inside(lib, rest) : null);
  }

  private inside(rel: string, path: readonly string[]): Target | null {
    // `use error::error;` expands `error::x` to itself plus one, without end.
    if (path.length > 12) return null;
    // `super::super::x`: the second one is read from the parent.
    if (path.length === 0) return { file: rel, symbol: null };
    if (path[0] === "super" || path[0] === "self") return this.resolve(rel, path);
    const key = `${rel}\0${path.join("::")}`;
    const known = this.known.get(key);
    if (known !== undefined) return known;
    this.known.set(key, null);
    const hit = this.find(rel, path);
    this.known.set(key, hit);
    return hit;
  }

  private find(rel: string, path: readonly string[]): Target | null {
    const [first = "", ...rest] = path;
    const symbol = path.length <= 2 ? path.join(".") : null;
    if (symbol && this.hasNode(`symbol:${rel}#${symbol}`)) return { file: rel, symbol };
    const child = this.child(rel, first);
    if (child) return this.inside(child, rest);
    const uses = this.files.get(rel)?.uses ?? [];
    for (const u of uses) {
      if (u.local === first && !(u.path.length === 1 && u.path[0] === first)) {
        const hit = this.resolve(rel, [...u.path, ...rest]);
        if (hit) return hit;
      }
    }
    for (const u of uses) {
      if (u.local !== "*") continue;
      const hit = this.resolve(rel, [...u.path, ...path]);
      if (hit) return hit;
    }
    return null;
  }
}

export function readRustFile(abs: string): RustFile | null {
  try { return scanRust(readFileSync(abs, "utf8")); } catch { return null; }
}
