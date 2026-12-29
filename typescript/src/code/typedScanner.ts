// Swift and Kotlin source → symbols, held types and calls, without a compiler. The text becomes tokens (comments and
// strings gone, the code inside "\(…)" and "${…}" kept), then one walk over the declarations and expressions notes what
// each name was declared as. `typedResolver` follows the names once every file is read.
//
// Limits: the type of a generic value, an array element, `$0` or an inferred closure result is not known, so a method
// called on it has no link. Overloads that differ only in the types of their arguments are not told apart.

import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { countLines } from "./lineScanner.js";

export type TypedLanguage = "swift" | "kotlin";
const LANGUAGE: Record<string, TypedLanguage> = { ".swift": "swift", ".kt": "kotlin", ".kts": "kotlin" };
export const TYPED_EXTS = new Set(Object.keys(LANGUAGE));

export interface CallArgs {
  /** One entry per argument: its label, or null. */
  labels: Array<string | null>;
  /** Closures after the parentheses. */
  trailing: boolean;
}

/** An expression or a written type, to be followed later. `scope` is the enclosing type's full name. */
export type TypedRef =
  | { k: "type"; file: string; scope: string | null; path: string[] }
  | { k: "name"; file: string; scope: string | null; name: string; call: CallArgs | null; on?: TypedRef }
  | { k: "self" | "super"; file: string; scope: string }
  | { k: "member"; of: TypedRef; name: string; call: CallArgs | null };

export interface Param {
  label: string | null;
  optional: boolean;
  variadic: boolean;
}

export interface TypedFunc {
  /** `name`, or `Type.name`. */
  full: string;
  name: string;
  /** The type it belongs to, as written: `A.B`, or the receiver of a Kotlin extension function. */
  owner: string | null;
  params: Param[];
  returns: TypedRef | null;
  /** Private: only its own file sees it. */
  hidden: boolean;
  line: number;
}

export interface TypedType {
  full: string;
  kind: "class" | "struct" | "enum" | "actor" | "protocol" | "interface" | "object" | "extension" | "typealias";
  supers: TypedRef[];
  /** Properties; null when the type is not known. A property hides a function of the same name. */
  props: Map<string, TypedRef | null>;
  alias: TypedRef | null;
  hidden: boolean;
  line: number;
}

export interface TypedFile {
  language: TypedLanguage;
  loc: number;
  /** Kotlin's `package`. */
  pkg: string;
  /** Module (Swift) or full path (Kotlin, `.*` kept). */
  imports: string[];
  /** Kotlin: local name → full path. */
  aliases: Map<string, string>;
  types: TypedType[];
  funcs: TypedFunc[];
  props: Map<string, TypedRef | null>;
  calls: Array<{ from: string; ref: TypedRef }>;
}

interface Tokens {
  text: string[];
  /** Line of each token. */
  line: number[];
  /** The token is the first of its line. */
  fresh: boolean[];
  /** Index of the bracket that closes this one. */
  close: number[];
}

const LITERAL = '""';
const WORD = /[\p{L}_][\p{L}\p{N}_]*/uy;
const NUMBER = /\d(?:[\w]|\.\d)*/y;
const OPERATOR = /->|\?\.|!!|::|\?\?|\?:|&&|\|\||===|!==|[=!<>]=|[-+*/%]=|\.\.[.<]?|[^]/uy;
const isWord = (t: string | undefined): t is string => t !== undefined && /^[\p{L}_]/u.test(t);

export function tokenize(text: string, language: TypedLanguage): Tokens {
  const out: Tokens = { text: [], line: [], fresh: [], close: [] };
  let line = 1;
  let endLine = 0;
  const push = (t: string): void => {
    out.fresh.push(line !== endLine);
    out.text.push(t);
    out.line.push(line);
    endLine = line;
  };
  /** Reads code up to the end, or to the bracket that ends an interpolation; returns the place after it. */
  const read = (from: number, until: string | null): number => {
    let i = from;
    let depth = 0;
    while (i < text.length) {
      const c = text[i]!;
      if (c === "\n") { line++; i++; continue; }
      if (c === " " || c === "\t" || c === "\r") { i++; continue; }
      if (c === "/" && text[i + 1] === "/") { const n = text.indexOf("\n", i); i = n < 0 ? text.length : n; continue; }
      if (c === "/" && text[i + 1] === "*") {
        let nested = 1;
        for (i += 2; nested > 0 && i < text.length;) {
          if (text.startsWith("/*", i)) { nested++; i += 2; }
          else if (text.startsWith("*/", i)) { nested--; i += 2; }
          else { if (text[i] === "\n") line++; i++; }
        }
        continue;
      }
      const hashes = language === "swift" && c === "#" ? /#*/y : null;
      if (hashes) hashes.lastIndex = i;
      const pounds = hashes?.exec(text)?.[0].length ?? 0;
      if (text[i + pounds] === '"') { i = string(i + pounds, pounds); continue; }
      if (pounds > 0 && text[i + pounds] === "/") { // an extended regular expression, #/…/#
        const end = text.indexOf(`/${"#".repeat(pounds)}`, i + pounds + 1);
        push(LITERAL);
        const stop = end < 0 ? text.length : end + 1 + pounds;
        for (; i < stop; i++) if (text[i] === "\n") line++;
        continue;
      }
      if (c === "'" && language === "kotlin") {
        const m = /'(?:\\u....|\\.|[^\\'\n])'/y;
        m.lastIndex = i;
        const hit = m.exec(text);
        if (hit) { push(LITERAL); i += hit[0].length; continue; }
      }
      if (c === "`") {
        const end = text.indexOf("`", i + 1);
        if (end > 0) { push(text.slice(i + 1, end)); i = end + 1; continue; }
      }
      if (c === "$" && language === "swift") { // `$0`, `$model`: a value of a type that is not written
        WORD.lastIndex = i + 1;
        NUMBER.lastIndex = i + 1;
        const m = WORD.exec(text) ?? NUMBER.exec(text);
        push(LITERAL);
        i += 1 + (m?.[0].length ?? 0);
        continue;
      }
      WORD.lastIndex = i;
      const word = WORD.exec(text);
      if (word) { push(word[0]); i += word[0].length; continue; }
      NUMBER.lastIndex = i;
      const number = NUMBER.exec(text);
      if (number) { push(LITERAL); i += number[0].length; continue; }
      OPERATOR.lastIndex = i;
      const op = OPERATOR.exec(text)![0];
      if (until !== null) {
        if (op === "(" || op === "{") depth++;
        else if (op === ")" || op === "}") { if (depth === 0) return i + 1; depth--; }
      }
      push(op);
      i += op.length;
    }
    return i;
  };
  /** Reads a string from its first quote; the code inside becomes tokens between parentheses after the literal. */
  const string = (from: number, pounds: number): number => {
    const triple = text.startsWith('"""', from);
    const close = (triple ? '"""' : '"') + "#".repeat(pounds);
    const escape = `\\${"#".repeat(pounds)}`;
    push(LITERAL);
    let i = from + (triple ? 3 : 1);
    while (i < text.length) {
      if (text.startsWith(close, i)) {
        i += close.length;
        while (triple && language === "kotlin" && text[i] === '"') i++; // """a""""
        break;
      }
      if (text[i] === "\n") { if (!triple) break; line++; i++; continue; } // a quote that never closes ends with its line
      const code = language === "swift" ? text.startsWith(`${escape}(`, i) : text.startsWith("${", i);
      if (code) {
        push("(");
        i = read(i + (language === "swift" ? escape.length + 1 : 2), ")");
        push(")");
      } else if (language === "swift" ? text.startsWith(escape, i) : text[i] === "\\" && !triple) {
        const at = i + (language === "swift" ? escape.length : 1);
        i = text[at] === "\n" ? at : at + 1;
      } else i++;
    }
    endLine = line;
    return i;
  };
  read(0, null);
  const open: number[] = [];
  const pair: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  for (let i = 0; i < out.text.length; i++) {
    const t = out.text[i]!;
    out.close.push(out.text.length);
    if (t === "(" || t === "[" || t === "{") open.push(i);
    else if (pair[t]) {
      const at = open.map((o) => out.text[o]).lastIndexOf(pair[t]);
      if (at < 0) continue;
      for (const o of open.splice(at)) out.close[o] = i;
    }
  }
  return out;
}

interface Context {
  /** Enclosing type, full name. */
  type: string | null;
  /** The symbol calls belong to. */
  owner: string | null;
  /** Directly in a type's body, at the top of the file, or in code. */
  place: "type" | "top" | "code";
  /** Local names, inner last. Null: a local of unknown type, which still hides an outer name. */
  vars: Array<Map<string, TypedRef | null>>;
  /** Kotlin `x.apply { … }`: names are looked up on `x` first; null when `x` cannot be followed. */
  on?: TypedRef | null;
  /** In a `private` type or extension. */
  hidden?: boolean;
}

const TYPE_WORDS: Record<TypedLanguage, ReadonlySet<string>> = {
  swift: new Set(["class", "struct", "enum", "actor", "protocol", "extension"]),
  kotlin: new Set(["class", "interface", "object"]),
};
const MODIFIERS = new Set(["public", "open", "internal", "package", "private", "fileprivate", "final", "static", "class", "override", "mutating", "nonmutating",
  "nonisolated", "isolated", "indirect", "lazy", "weak", "unowned", "required", "convenience", "dynamic", "optional", "async", "distributed", "borrowing", "consuming",
  "protected", "abstract", "sealed", "data", "enum", "annotation", "inner", "value", "inline", "infix", "operator", "suspend", "tailrec", "external", "const",
  "lateinit", "expect", "actual", "companion", "fun"]);
const TYPE_MODIFIERS = new Set(["inout", "some", "any", "borrowing", "consuming", "sending", "isolated", "nonisolated", "suspend", "in", "out", "vararg", "repeat", "each", "copy"]);
/** Words that are never the head of an expression. */
const NOT_NAMES = new Set(["if", "else", "for", "while", "repeat", "do", "switch", "case", "default", "guard", "return", "throw", "throws", "rethrows", "try", "catch", "defer",
  "break", "continue", "fallthrough", "in", "is", "as", "await", "async", "where", "import", "nil", "true", "false", "null", "when", "finally", "by", "typealias",
  "associatedtype", "operator", "precedencegroup", "init", "deinit", "subscript", "let", "var", "val", "fun", "func", "package", "constructor", "some", "any", "consume", "yield"]);
const ACCESSORS = new Set(["get", "set", "willSet", "didSet", "_read", "_modify"]);
const WITH_RECEIVER = new Set(["apply", "run", "with"]);

export function scanTyped(text: string, language: TypedLanguage, rel: string): TypedFile {
  const swift = language === "swift";
  const { text: tok, line, fresh, close } = tokenize(text, language);
  const file: TypedFile = {
    language, loc: countLines(text), pkg: "", imports: [], aliases: new Map(), types: [], funcs: [], props: new Map(), calls: [],
  };
  const typeWords = TYPE_WORDS[language];

  const inner = (c: Context, change: Partial<Context> = {}): Context => ({ ...c, vars: [...c.vars, new Map()], ...change });
  const bind = (c: Context, name: string, ref: TypedRef | null): void => { c.vars[c.vars.length - 1]?.set(name, ref); };

  // ---- types ---------------------------------------------------------------------------------------------------

  /** The place after `<…>`, or -1 when it is a comparison. */
  const generics = (at: number): number => {
    let depth = 0;
    for (let i = at; i < Math.min(tok.length, at + 1000); i++) {
      const t = tok[i]!;
      if (t === "<") depth++;
      else if (t === ">") { if (--depth === 0) return i + 1; }
      else if (t === "(" || t === "[") i = close[i]!;
      else if (!isWord(t) && ![",", ".", ":", "?", "*", "&", "->", "@", "...", "?.", "!"].includes(t)) return -1;
    }
    return -1;
  };

  const attribute = (at: number): number => {
    let i = at + 1;
    while (isWord(tok[i]) && [".", ":"].includes(tok[i + 1] ?? "") && isWord(tok[i + 2])) i += 2; // @file:JvmName, @a.B
    i++;
    if (tok[i] === "<" && generics(i) > 0) i = generics(i);
    return tok[i] === "(" && !fresh[i] ? close[i]! + 1 : i;
  };

  /** An attribute of a type: in `@escaping (Int) -> Void` the brackets are not its own. */
  const typeAttribute = (at: number): number => (swift && !["convention", "isolated"].includes(tok[at + 1] ?? "") ? at + 2 : attribute(at));

  const readType = (from: number, scope: string | null): { ref: TypedRef | null; next: number } => {
    let i = from;
    while (tok[i] === "@" || TYPE_MODIFIERS.has(tok[i] ?? "")) i = tok[i] === "@" ? typeAttribute(i) : i + 1;
    let ref: TypedRef | null = null;
    if (tok[i] === "(" || tok[i] === "[") i = close[i]! + 1;
    else if (isWord(tok[i])) {
      const path = [tok[i++]!];
      for (;;) {
        if (tok[i] === "<") { const end = generics(i); if (end < 0) break; i = end; }
        if (tok[i] !== "." || !isWord(tok[i + 1])) break;
        path.push(tok[i + 1]!);
        i += 2;
      }
      if (!["Type", "Protocol"].includes(path[path.length - 1]!)) ref = { k: "type", file: rel, scope, path };
    } else return { ref: null, next: i };
    while (["?", "!"].includes(tok[i] ?? "") && !fresh[i]) i++;
    if (tok[i] === "&") i = readType(i + 1, scope).next;
    if (!swift && tok[i] === "." && tok[i + 1] === "(") i = close[i + 1]! + 1; // A.(B) -> C
    let arrow = i;
    while (swift && ["async", "throws"].includes(tok[arrow] ?? "")) arrow = tok[arrow + 1] === "(" ? close[arrow + 1]! + 1 : arrow + 1;
    if (tok[arrow] === "->") return { ref: null, next: readType(arrow + 1, scope).next };
    return { ref, next: i };
  };

  // ---- expressions ---------------------------------------------------------------------------------------------

  /** Walks the arguments between `open` and its bracket. */
  const readArgs = (open: number, c: Context): Array<string | null> => {
    const end = close[open]!;
    const labels: Array<string | null> = [];
    for (let i = open + 1; i < end;) {
      const labelled = (isWord(tok[i]) || tok[i] === LITERAL) && tok[i + 1] === (swift ? ":" : "=");
      labels.push(labelled ? tok[i]! : null);
      let stop = i;
      while (stop < end && tok[stop] !== ",") stop = ["(", "[", "{"].includes(tok[stop]!) ? close[stop]! + 1 : stop + 1;
      walk(labelled ? i + 2 : i, stop, c);
      i = stop + 1;
    }
    return labels;
  };

  /** `(…)` and closures after a name: the call it makes, or null. `bare`: a `{` here opens a block, not a closure. */
  const readCall = (from: number, c: Context, name: string, of: TypedRef | null | undefined, bare: boolean): { call: CallArgs | null; next: number } => {
    let i = from;
    if (tok[i] === "<" && !fresh[i]) {
      const end = generics(i);
      if (end > 0 && (tok[end] === "(" || (tok[end] === "{" && !bare)) && !fresh[end]) i = end;
    }
    let labels: Array<string | null> | null = null;
    if (tok[i] === "(" && !fresh[i]) { labels = readArgs(i, c); i = close[i]! + 1; }
    let trailing = false;
    while (!bare && tok[i] === "{" && !fresh[i]) {
      const receiver = name === "with" && of === undefined ? null : of;
      const change: Partial<Context> = !swift && WITH_RECEIVER.has(name) && receiver !== undefined ? { on: receiver } : {};
      const block = inner(c, { ...change, place: "code" });
      if (!swift) bind(block, "it", (name === "let" || name === "also") && of ? of : null);
      closure(i, block);
      trailing = true;
      i = close[i]! + 1;
      if (swift && isWord(tok[i]) && tok[i + 1] === ":" && tok[i + 2] === "{") i += 2;
      else break;
    }
    return { call: labels || trailing ? { labels: labels ?? [], trailing } : null, next: labels || trailing ? i : from };
  };

  /** One expression from its first name: `a.b(c)?.d { … }`. Notes its calls; `ref` is what the whole of it holds. */
  const chain = (from: number, c: Context, bare: boolean): { ref: TypedRef | null; next: number } => {
    let i = from;
    let ref: TypedRef | null = null;
    const note = (call: CallArgs | null, at: TypedRef | null): void => { if (call && at && c.owner) file.calls.push({ from: c.owner, ref: at }); };
    if (isWord(tok[i])) {
      const name = tok[i++]!;
      if (name === "self" || name === "this" || name === "super") {
        if (!swift && tok[i] === "@") i += 2;
        else if (c.type && (c.on === undefined || name === "super")) ref = { k: name === "super" ? "super" : "self", file: rel, scope: c.type };
        if (!swift && name === "super" && tok[i] === "<") i = Math.max(i, generics(i));
        if (tok[i] === "(") { readArgs(i, c); i = close[i]! + 1; }
      } else {
        let local: TypedRef | null | undefined;
        for (let v = c.vars.length - 1; v >= 0 && local === undefined; v--) local = c.vars[v]!.get(name);
        const { call, next } = readCall(i, c, name, undefined, bare);
        i = next;
        if (local !== undefined) ref = call ? null : local;
        else if (c.on === null && !/^\p{Lu}/u.test(name)) ref = null;
        else if (name === "Self" && c.type) ref = { k: "type", file: rel, scope: null, path: c.type.split(".") };
        else ref = { k: "name", file: rel, scope: c.type, name, call, ...(c.on ? { on: c.on } : {}) };
        note(call, ref);
      }
    }
    for (;;) {
      const t = tok[i];
      if (t === "[" && !fresh[i]) { walk(i + 1, close[i]!, c); i = close[i]! + 1; ref = null; }
      else if (t === "(" && !fresh[i]) { readArgs(i, c); i = close[i]! + 1; ref = null; }
      // `a!.b`, `a?[0]`; `a ? .b : .c` is a choice, and `a?.b` is one token.
      else if (t === "!!" || (t === "!" && !fresh[i] && [".", "[", "("].includes(tok[i + 1] ?? "")) || (t === "?" && !fresh[i] && ["[", "("].includes(tok[i + 1] ?? ""))) i++;
      else if ((t === "." || t === "?.") && (isWord(tok[i + 1]) || tok[i + 1] === LITERAL)) {
        const name = tok[i + 1]!;
        const { call, next } = readCall(i + 2, c, name, ref, bare);
        i = next;
        // `.self`, and the Kotlin functions that give their receiver back
        if (name === "self" || (call && !swift && (name === "apply" || name === "also"))) continue;
        ref = ref && name !== LITERAL && name !== "init" ? { k: "member", of: ref, name, call } : name === "init" && call ? ref : null;
        note(call, ref);
      } else if (t === "::" && isWord(tok[i + 1])) { i += 2; ref = null; }
      else return { ref, next: Math.max(i, from + 1) };
    }
  };

  /** What `= …` gives a variable: its chain when that is the whole expression, or the type it is cast to. */
  const valueOf = (from: number, c: Context, bare: boolean): { ref: TypedRef | null; next: number } => {
    let i = from;
    while (["try", "await", "?", "!"].includes(tok[i] ?? "")) i++;
    if (!isWord(tok[i]) || NOT_NAMES.has(tok[i]!)) return { ref: null, next: i };
    const { ref, next } = chain(i, c, bare);
    if (tok[next] === "as") {
      const typed = readType(["?", "!"].includes(tok[next + 1] ?? "") ? next + 2 : next + 1, c.type);
      return typed;
    }
    const ends = next >= tok.length || fresh[next] || [",", ")", "}", "]", "{", ";", "??", "?:", "else"].includes(tok[next]!);
    return { ref: ends ? ref : null, next };
  };

  /** `{ a, b: T in …}` or `{ a, b -> …}`: binds the names, then walks the body. */
  const closure = (open: number, c: Context): void => {
    const end = close[open]!;
    const arrow = swift ? "in" : "->";
    let i = open + 1;
    if (swift) while (tok[i] === "@") i = typeAttribute(i);
    if (swift && tok[i] === "[") i = close[i]! + 1;
    const names: Array<[string, TypedRef | null]> = [];
    const list = (from: number, stop: number): number => {
      let at = from;
      while (at < stop) {
        if (tok[at] === "(") { list(at + 1, close[at]!); at = close[at]! + 1; }
        else if (isWord(tok[at]) && tok[at] !== arrow) {
          let name = tok[at++]!;
          if (swift && isWord(tok[at]) && tok[at] !== arrow && tok[at + 1] === ":") name = tok[at++]!;
          let ref: TypedRef | null = null;
          if (tok[at] === ":") { const typed = readType(at + 1, c.type); ref = typed.ref; at = typed.next; }
          names.push([name, ref]);
        } else return at;
        if (tok[at] !== ",") return at;
        at++;
      }
      return at;
    };
    let at = list(i, end);
    if (swift) {
      while (["async", "throws"].includes(tok[at] ?? "")) at = tok[at + 1] === "(" ? close[at + 1]! + 1 : at + 1;
      if (tok[at] === "->") at = readType(at + 1, c.type).next;
    }
    if (at < end && tok[at] === arrow && (swift || names.length > 0)) {
      for (const [name, ref] of names) bind(c, name, ref);
      i = at + 1;
    }
    walk(i, end, c);
  };

  // ---- declarations -------------------------------------------------------------------------------------------

  /** Binds a parameter list in `c` and reads its defaults. */
  const readParams = (open: number, c: Context, onField?: (name: string, ref: TypedRef | null) => void): Param[] => {
    const end = close[open]!;
    const out: Param[] = [];
    for (let i = open + 1; i < end;) {
      const words: string[] = [];
      while (i < end && tok[i] !== ":" && tok[i] !== ",") {
        if (tok[i] === "@") i = attribute(i);
        else words.push(tok[i++]!);
      }
      const name = words[words.length - 1];
      let variadic = words.includes("vararg");
      let optional = false;
      let ref: TypedRef | null = null;
      if (tok[i] === ":") { const typed = readType(i + 1, c.type); ref = typed.ref; i = typed.next; }
      if (tok[i] === "...") { variadic = true; ref = null; i++; }
      const from = i;
      while (i < end && tok[i] !== ",") i = ["(", "[", "{"].includes(tok[i]!) ? close[i]! + 1 : i + 1;
      if (tok[from] === "=") { optional = true; walk(from + 1, i, c); }
      i++;
      if (!name) continue;
      if (words.includes("vararg")) ref = null;
      bind(c, name, ref);
      if (words.includes("val") || words.includes("var")) onField?.(name, ref);
      const label = swift ? words[0]! : name;
      out.push({ label: label === "_" ? null : label, optional, variadic });
    }
    return out;
  };

  /** Where a Kotlin expression body ends: at a new line that does not carry it on. */
  const expressionEnd = (from: number, end: number): number => {
    const joins = new Set([".", "?.", "?:", "&&", "||", "+", "-", "*", "/", "=", "->", ",", "::", "?", ":", "else", "in", "is", "as"]);
    let i = from;
    while (i < end) {
      if (i > from && fresh[i] && !joins.has(tok[i]!) && !joins.has(tok[i - 1]!)) return i;
      i = ["(", "[", "{"].includes(tok[i]!) ? close[i]! + 1 : i + 1;
    }
    return end;
  };

  /** Whether a modifier before `at` limits the declaration to its file. */
  const isHidden = (at: number): boolean => {
    for (let i = at - 1; i >= 0; i--) {
      const t = tok[i]!;
      if ((t === "private" || t === "fileprivate") && tok[i + 1] !== "(") return true;
      if (!MODIFIERS.has(t)) return false;
    }
    return false;
  };

  const readFunction = (at: number, end: number, c: Context): number => {
    const word = tok[at]!;
    let i = at + 1;
    let name = word;
    let receiver: string[] = [];
    if (word === "func") {
      name = tok[i++]!;
      while (i < end && tok[i] !== "(" && (!isWord(name) || tok[i] !== "<")) name += tok[i++]; // an operator of more than one sign
    } else if (word === "fun") {
      if (tok[i] === "<") i = Math.max(i + 1, generics(i));
      const path: string[] = [];
      while (i < end && tok[i] !== "(" && tok[i] !== "=" && tok[i] !== "{") {
        if (tok[i] === "@") { i = attribute(i); continue; }
        if (tok[i] === "<") { const next = generics(i); if (next < 0) break; i = next; continue; }
        if (isWord(tok[i])) path.push(tok[i]!);
        i++;
      }
      name = path.pop() ?? "";
      receiver = path;
    }
    while (["?", "!"].includes(tok[i] ?? "")) i++;
    let params = "";
    if (tok[i] === "<") { const next = generics(i); if (next > 0) { params = tok.slice(i, next).join(" "); i = next; } }
    const isCode = c.place === "code";
    const owner = receiver.length > 0 ? receiver.join(".") : c.type;
    const full = isCode ? null : owner ? `${owner}.${name}` : name;
    // An initializer, a subscript and a Kotlin constructor have no node of their own: their calls are the type's.
    const own = full !== null && (word === "func" || word === "fun") && isWord(name);
    if (isCode && name) bind(c, name, null);
    // A Kotlin constructor's parameters are seen by initializers only, not by methods.
    const body = inner(c.place === "type" ? { ...c, vars: [] } : c, { place: "code", owner: own ? full : c.owner, ...(receiver.length > 0 ? { type: receiver.join(".") } : {}) });
    for (const m of params.matchAll(/(?:^<|,) (\w+)(?: : ((?:\w+ \. )*\w+))?/g)) generic(body, m[1]!, m[2]);
    const list = tok[i] === "(" ? readParams(i, body) : [];
    if (tok[i] === "(") i = close[i]! + 1;
    const locals = body.vars[body.vars.length - 1]!;
    const unmask = (ref: TypedRef | null): TypedRef | null => {
      const base = ref?.k === "type" && ref.path.length === 1 ? locals.get(` ${ref.path[0]}`) : undefined;
      return base === undefined ? ref : base;
    };
    for (const [key, ref] of locals) if (!key.startsWith(" ")) locals.set(key, unmask(ref));
    let returns: TypedRef | null = null;
    if (swift) {
      while (["async", "throws", "rethrows", "reasync"].includes(tok[i] ?? "")) i = tok[i + 1] === "(" ? close[i + 1]! + 1 : i + 1;
      if (tok[i] === "->") { const typed = readType(i + 1, c.type); returns = typed.ref; i = typed.next; }
    } else if (tok[i] === ":") {
      if (word === "constructor") { i += 2; if (tok[i] === "(") { readArgs(i, body); i = close[i]! + 1; } }
      else { const typed = readType(i + 1, c.type); returns = typed.ref; i = typed.next; }
    }
    if (tok[i] === "where") while (i < end && tok[i] !== "{" && tok[i] !== "}" && tok[i] !== "=" && !(fresh[i] && (MODIFIERS.has(tok[i]!) || NOT_NAMES.has(tok[i]!)) && tok[i] !== "where")) i++;
    returns = unmask(returns);
    const at0 = file.funcs.length;
    if (own) file.funcs.push({ full: full!, name, owner, params: list, returns, hidden: isHidden(at) || c.hidden === true, line: line[at]! });
    if (tok[i] === "{") { walk(i + 1, close[i]!, body); return close[i]! + 1; }
    if (!swift && tok[i] === "=") {
      const stop = expressionEnd(i + 1, end);
      const value = valueOf(i + 1, body, false);
      if (own && !returns && value.next >= stop) file.funcs[at0]!.returns = value.ref;
      walk(value.next, stop, body);
      return stop;
    }
    return i;
  };
  /** `<T: Base>`: a value of type `T` answers to `Base`. Kept beside the values, under a name no value can have. */
  const generic = (c: Context, name: string, base: string | undefined): void => {
    bind(c, ` ${name}`, base ? { k: "type", file: rel, scope: c.type, path: base.split(" . ") } : null);
  };

  const readTypeDeclaration = (at: number, end: number, c: Context): number => {
    const word = tok[at]!;
    const companion = !swift && tok[at - 1] === "companion";
    let i = at + 1;
    const path: string[] = [];
    if (isWord(tok[i]) && !(word === "object" && fresh[i])) {
      path.push(tok[i++]!);
      while (tok[i] === "." && isWord(tok[i + 1])) { path.push(tok[i + 1]!); i += 2; }
    }
    if (tok[i] === "<") i = Math.max(i + 1, generics(i));
    const isCode = c.place === "code"; // a type inside a function has no node; its code belongs to the function
    const full = path.length > 0 && !companion && !isCode ? (c.type && word !== "extension" ? `${c.type}.${path.join(".")}` : path.join(".")) : c.type;
    if (isCode && path[0]) bind(c, path[0], null);
    const kind = word === "class" && !swift && tok[at - 1] === "enum" ? "enum" : word as TypedType["kind"];
    const type: TypedType = { full: full ?? "", kind, supers: [], props: new Map(), alias: null, hidden: isHidden(at) || c.hidden === true, line: line[at]! };
    if (!isCode && !companion && path.length > 0) file.types.push(type);
    const props = companion ? file.types.find((t) => t.full === full)?.props ?? type.props : type.props;
    const body = inner(c, isCode ? {} : { place: "type", type: full, owner: full, hidden: type.hidden });
    if (!swift) {
      // `@Inject internal constructor(…)`, often on a line of its own; the same words without it open the next declaration.
      let ctorAt = i;
      while (tok[ctorAt] === "@" || (MODIFIERS.has(tok[ctorAt] ?? "") && tok[ctorAt] !== "constructor")) ctorAt = tok[ctorAt] === "@" ? attribute(ctorAt) : ctorAt + 1;
      if (tok[ctorAt] === "constructor") i = ctorAt + 1;
      if (tok[i] === "(") {
        const ctor = inner(body, { place: "code" });
        readParams(i, ctor, (name, ref) => props.set(name, ref));
        // A property's initializer and `init` see the constructor's parameters.
        for (const [name, ref] of ctor.vars[ctor.vars.length - 1]!) if (!props.has(name)) bind(body, name, ref);
        i = close[i]! + 1;
      }
    }
    if (tok[i] === ":") {
      do {
        const typed = readType(i + 1, c.type);
        if (typed.ref) type.supers.push(typed.ref);
        i = Math.max(typed.next, i + 1);
        if (!swift && tok[i] === "(") { readArgs(i, inner(body, { place: "code" })); i = close[i]! + 1; }
        if (!swift && tok[i] === "by") i = valueOf(i + 1, inner(body, { place: "code" }), true).next;
      } while (tok[i] === ",");
    }
    if (tok[i] === "where") while (i < end && tok[i] !== "{" && tok[i] !== "}") i++;
    if (tok[i] !== "{") return i;
    const stop = close[i]!;
    i++;
    if (kind === "enum" && !swift) { // entries: `A(1), B { … };`
      while (i < stop && tok[i] !== ";" && !(fresh[i] && MODIFIERS.has(tok[i]!)) && !NOT_NAMES.has(tok[i]!)) {
        if (tok[i] === "@") { i = attribute(i); continue; }
        if (tok[i] === "(") { readArgs(i, inner(body, { place: "code" })); i = close[i]!; }
        else if (tok[i] === "{") { walk(i + 1, close[i]!, inner(body, { place: "code" })); i = close[i]!; }
        else if (isWord(tok[i])) props.set(tok[i]!, { k: "type", file: rel, scope: null, path: full!.split(".") });
        i++;
      }
    }
    held.set(body, props);
    walk(i, stop, body);
    return stop + 1;
  };
  /** The properties of the type whose body a context is. */
  const held = new WeakMap<Context, Map<string, TypedRef | null>>();

  const readVariable = (at: number, c: Context, bare: boolean): number => {
    let i = at + 1;
    const store = (name: string, ref: TypedRef | null): void => {
      if (c.place === "type") held.get(c)?.set(name, ref);
      else if (c.place === "top") file.props.set(name, ref);
      else bind(c, name, ref);
    };
    if (!swift && tok[i] === "<") i = Math.max(i + 1, generics(i));
    if (tok[i] === "(" || (tok[i] === "." && isWord(tok[i + 1]))) { // `let (a, b)`, `case let .some(a)`
      while (tok[i] === "." || isWord(tok[i])) i++;
      if (tok[i] !== "(") return i;
      for (let j = i + 1; j < close[i]!; j++) if (isWord(tok[j]) && tok[j + 1] !== ":" && tok[j - 1] !== ".") bind(c, tok[j]!, null);
      return close[i]! + 1;
    }
    if (!isWord(tok[i])) return i;
    let name = tok[i++]!;
    let type = c.type;
    if (!swift) while (tok[i] === "." && isWord(tok[i + 1])) { type = name; name = tok[i + 1]!; i += 2; } // val Foo.bar
    let ref: TypedRef | null = null;
    const typed = tok[i] === ":";
    if (typed) ({ ref, next: i } = readType(i + 1, c.type));
    // `if let store {` keeps what `store` is.
    if (swift && bare && !typed && tok[i] !== "=") return i;
    if (type !== c.type) return i; // an extension property: its getter is walked as code of this place
    const value = c.place === "code" ? c : inner(c, { place: "code" });
    if (tok[i] === "=") {
      const read = valueOf(i + 1, value, bare);
      if (!typed) ref = read.ref;
      i = read.next;
      if (c.place !== "code" && !fresh[i] && ![",", "}", "{", ";"].includes(tok[i] ?? "}")) {
        // The rest of a longer initializer, before the next declaration changes what a name means.
        const stop = expressionEnd(i, tok.length);
        store(name, ref);
        walk(i, stop, value);
        return stop;
      }
    }
    if (!swift && !ref && tok[i] === "by" && tok[i + 1] === "lazy" && tok[i + 2] === "{") {
      const lazy = valueOf(i + 3, inner(value), false);
      if (lazy.next === close[i + 2]) ref = lazy.ref;
    }
    store(name, ref);
    return i;
  };

  function walk(from: number, end: number, outer: Context): void {
    let c = outer;
    let bare = false; // between `if` and its `{`
    let i = from;
    while (i < end) {
      const t = tok[i]!;
      if (!swift && c !== outer && fresh[i] && t !== "{") c = outer;
      if (t === "@") { i = attribute(i); continue; }
      if (t === "#" && isWord(tok[i + 1])) {
        const directive = ["if", "elseif", "else", "endif", "sourceLocation"].includes(tok[i + 1]!);
        i += 2;
        while (directive && i < end && !fresh[i]) i++;
        continue;
      }
      if (t === "{") {
        const block = inner(c, { place: "code" });
        if (swift ? !bare : ["(", ",", "="].includes(tok[i - 1] ?? "")) closure(i, block); else walk(i + 1, close[i]!, block);
        i = close[i]! + 1;
        c = outer;
        bare = false;
        continue;
      }
      if (t === "(" || t === "[") { walk(i + 1, close[i]!, c); i = close[i]! + 1; continue; }
      if (t === "." || t === "?." || t === "::") { i = chain(i, c, bare).next; continue; }
      if (!isWord(t) || (swift && tok[i + 1] === ":" && !["default"].includes(t) && NOT_NAMES.has(t))) { i++; continue; }
      const next = tok[i + 1];
      if (typeWords.has(t) && !(t === "class" && swift && MODIFIERS.has(next ?? "")) && !(swift && ["func", "var", "let", "subscript"].includes(next ?? ""))
        && (isWord(next) || t === "object") && (t !== "actor" || c.place !== "code")) { i = readTypeDeclaration(i, end, c); continue; }
      if (t === "func" || (t === "fun" && next !== "interface") || (c.place === "type" && (t === "init" || t === "subscript" || t === "constructor") && next !== "{")) {
        i = readFunction(i, end, c);
        continue;
      }
      if (t === "let" || t === "var" || t === "val") { i = readVariable(i, c, bare); continue; }
      if (t === "typealias" && isWord(next)) {
        let at = i + 2;
        if (tok[at] === "<") at = Math.max(at + 1, generics(at));
        if (tok[at] !== "=") { i = at; continue; }
        const typed = readType(at + 1, c.type);
        if (c.place !== "code") {
          file.types.push({ full: c.type ? `${c.type}.${next}` : next, kind: "typealias", supers: [], props: new Map(), alias: typed.ref, hidden: isHidden(i), line: line[i]! });
        }
        i = typed.next;
        continue;
      }
      if (t === "import" && c.place === "top" && isWord(next)) {
        let at = i + 1;
        if (swift && ["struct", "class", "enum", "protocol", "func", "var", "let", "typealias"].includes(next)) at++;
        const path = [tok[at++]!];
        while (tok[at] === "." && !fresh[at]) { path.push(tok[at + 1]!); at += 2; }
        const spec = path.join(".");
        if (!file.imports.includes(spec)) file.imports.push(spec);
        if (!swift && path[path.length - 1] !== "*") {
          const renamed = tok[at] === "as" && isWord(tok[at + 1]) ? tok[at + 1]! : null;
          file.aliases.set(renamed ?? path[path.length - 1]!, spec);
          if (renamed) at += 2;
        }
        i = at;
        continue;
      }
      if (t === "package" && !swift && c.place === "top") {
        const path = [next as string];
        for (i += 2; tok[i] === "."; i += 2) path.push(tok[i + 1]!);
        file.pkg = path.join(".");
        continue;
      }
      if (t === "case" && swift && c.place === "type") { // `case a, b(Int), c = 1`
        for (i++; i < end && (isWord(tok[i]) || tok[i] === "," || tok[i] === "="); i++) {
          if (fresh[i] && tok[i - 1] !== "," && tok[i - 1] !== "case") break;
          if (tok[i + 1] === "(") i = close[i + 1]!;
          if (tok[i + 1] === "=") i += tok[i + 2] === "-" ? 3 : 2;
        }
        continue;
      }
      if (swift && ["if", "while", "switch", "guard", "catch", "for"].includes(t)) {
        bare = true;
        if (t !== "guard" && t !== "switch") c = inner(c);
        if (t === "catch") bind(c, "error", null);
        i++;
        if (t === "for") for (; i < end && tok[i] !== "in"; i++) if (isWord(tok[i]) && !NOT_NAMES.has(tok[i]!)) bind(c, tok[i]!, null);
        continue;
      }
      if (!swift && ["for", "catch", "when"].includes(t)) {
        c = inner(c);
        i++;
        if (tok[i] === "(") {
          const stop = close[i]!;
          i++;
          if (t === "for") for (; i < stop && tok[i] !== "in"; i++) if (isWord(tok[i]) && tok[i - 1] !== ":") bind(c, tok[i]!, null);
          if (t === "catch" && isWord(tok[i])) { bind(c, tok[i]!, tok[i + 1] === ":" ? readType(i + 2, c.type).ref : null); i = stop; }
          walk(i, stop, c);
          i = stop + 1;
        }
        continue;
      }
      if (ACCESSORS.has(t) && (next === "{" || (next === "(" && (tok[close[i + 1]! + 1] === "{" || tok[close[i + 1]! + 1] === "=")))) {
        const stop = next === "(" ? close[i + 1]! : i;
        c = inner(c, { place: "code" });
        if (next === "(") for (let j = i + 2; j < stop; j++) if (isWord(tok[j])) bind(c, tok[j]!, null);
        i = stop + 1;
        continue;
      }
      if (NOT_NAMES.has(t) || (MODIFIERS.has(t) && isWord(next) && !fresh[i + 1])) { i++; continue; }
      i = c.place === "code" ? chain(i, c, bare).next : chain(i, inner(c, { place: "code" }), bare).next;
    }
  }
  try { walk(0, tok.length, { type: null, owner: null, place: "top", vars: [] }); }
  catch (error) { if (!(error instanceof RangeError)) throw error; } // brackets nested past the stack: what was read is kept
  return file;
}

export function readTypedFile(abs: string, rel: string): TypedFile | null {
  try { return scanTyped(readFileSync(abs, "utf8"), LANGUAGE[extname(abs).toLowerCase()]!, rel); } catch { return null; }
}
