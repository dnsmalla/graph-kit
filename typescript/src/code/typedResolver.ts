// Follows the names of the Swift and Kotlin files (`typedScanner`) by the languages' own rules: a local first, then the
// enclosing types with what they inherit, then the module (Swift) or the package and the imports (Kotlin). A name that
// leads nowhere, or to more than one place, gets no link.

import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { CallArgs, Param, TypedFile, TypedFunc, TypedRef, TypedType } from "./typedScanner.js";

interface Func extends TypedFunc {
  file: string;
  /** Declared in an extension: a protocol's own declaration goes before its default. */
  extension: boolean;
}

interface Type {
  id: string;
  file: string;
  full: string;
  kind: TypedType["kind"];
  hidden: boolean;
  supers: TypedRef[];
  alias: TypedRef | null;
  props: Map<string, TypedRef | null>;
  funcs: Map<string, Func[]>;
}

/** What an expression holds, or the type itself (`Foo` in `Foo.make()`), and the symbol it calls or names. */
interface Value {
  type: Type | null;
  symbol: string | null;
}

const NOTHING: Value = { type: null, symbol: null };
const push = <T>(map: Map<string, T[]>, key: string, value: T): void => {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
};

export class TypedResolver {
  /** `language full` → every type of that name. */
  private types = new Map<string, Type[]>();
  /** The type a file's own code means by a full name, with its extensions followed. */
  private byPart = new Map<string, Type>();
  private funcs = new Map<string, Func[]>();
  /** `language name` → the files with a top-level value of that name. */
  private values = new Map<string, string[]>();
  private spaces = new Map<string, { name: string; pack: boolean }>();
  private folders = new Map<string, { name: string; pack: boolean } | null>();
  // Also what stops a cycle (`let a = b; let b = a`): a ref being followed counts as unknown.
  private known = new Map<TypedRef, Value>();

  constructor(private root: string, private files: ReadonlyMap<string, TypedFile>) {
    for (const [file, facts] of files) {
      this.spaces.set(file, facts.language === "kotlin" ? { name: facts.pkg, pack: true } : this.module(dirname(file)));
      for (const name of facts.props.keys()) push(this.values, `${facts.language} ${name}`, file);
      for (const t of facts.types) {
        if (t.kind === "extension") continue;
        const own = this.byPart.get(`${file} ${t.full}`);
        if (own) { own.supers.push(...t.supers); for (const [k, v] of t.props) own.props.set(k, v); continue; } // `#if` variants
        const type: Type = { id: `symbol:${file}#${t.full}`, file, full: t.full, kind: t.kind, hidden: t.hidden, supers: [...t.supers], alias: t.alias, props: new Map(t.props), funcs: new Map() };
        push(this.types, `${facts.language} ${t.full}`, type);
        this.byPart.set(`${file} ${t.full}`, type);
      }
    }
    // Extensions once every type is known. One of a type that is not in the tree (`extension String`) makes it one here.
    const extended = (file: string, facts: TypedFile, full: string): Type => {
      const key = `${file} ${full}`;
      const own = this.byPart.get(key);
      if (own) return own;
      let type = this.findType(file, null, full.split("."));
      if (!type) {
        type = { id: "", file, full, kind: "extension", hidden: false, supers: [], alias: null, props: new Map(), funcs: new Map() };
        push(this.types, `${facts.language} ${full}`, type);
      }
      this.byPart.set(key, type);
      return type;
    };
    for (const [file, facts] of files) {
      for (const t of facts.types) {
        if (t.kind !== "extension") continue;
        const type = extended(file, facts, t.full);
        type.supers.push(...t.supers);
        for (const [name, ref] of t.props) if (!type.props.has(name)) type.props.set(name, ref);
      }
      const own = new Set(facts.types.filter((t) => t.kind !== "extension").map((t) => t.full));
      for (const f of facts.funcs) {
        const func: Func = { ...f, file, extension: f.owner !== null && !own.has(f.owner) };
        if (f.owner === null) push(this.funcs, `${facts.language} ${f.name}`, func);
        else push(extended(file, facts, f.owner).funcs, f.name, func);
      }
    }
  }

  /** The symbol a call names, or null. */
  symbol(ref: TypedRef): string | null {
    return this.follow(ref).symbol || null;
  }

  // ---- where a name can be seen --------------------------------------------------------------------------------

  /** A Swift file's module: the folder under `Sources`/`Tests` of a package, or the first folder beside a project. */
  private module(dir: string): { name: string; pack: boolean } {
    const known = this.folders.get(dir);
    if (known) return known;
    let found = { name: "", pack: false };
    if (dir !== "." && dir !== "") {
      const parent = dirname(dir);
      const listing = (at: string): string[] => { try { return readdirSync(join(this.root, at)); } catch { return []; } };
      const above = listing(parent);
      const pack = listing(dirname(parent)).includes("Package.swift") && parent !== "." && ["Sources", "Tests", "Plugins"].includes(basename(parent));
      if (pack || above.includes("Package.swift") && !["Sources", "Tests", "Plugins"].includes(basename(dir))) found = { name: basename(dir), pack: true };
      else if (above.some((n) => n.endsWith(".xcodeproj"))) found = { name: basename(dir), pack: false };
      else found = this.module(parent);
    }
    this.folders.set(dir, found);
    return found;
  }

  /** How near a declaration is to a file: 0 the file itself, 1 its module or package, 2 imported, null not seen. */
  private distance(from: string, to: { file: string; hidden: boolean; full: string }): number | null {
    if (from === to.file) return 0;
    if (to.hidden) return null;
    const here = this.spaces.get(from)!;
    const there = this.spaces.get(to.file)!;
    const facts = this.files.get(from)!;
    if (facts.language === "kotlin") {
      const path = there.name ? `${there.name}.${to.full}` : to.full;
      if (facts.imports.includes(path)) return 1;
      return here.name === there.name ? 2 : facts.imports.includes(`${path.slice(0, path.lastIndexOf("."))}.*`) ? 3 : null;
    }
    if (here.name === there.name && here.pack === there.pack) return 1;
    // Two targets of one Xcode project may share a folder without an import.
    return facts.imports.some((m) => m.split(".")[0] === there.name) || (!here.pack && !there.pack) ? 2 : null;
  }

  /** The nearest of `list`, all of them when equally near. */
  private nearest<T extends { file: string; hidden: boolean; full: string }>(from: string, list: readonly T[]): T[] {
    let best = Infinity;
    let out: T[] = [];
    for (const item of list) {
      const d = this.distance(from, item);
      if (d === null || d > best) continue;
      if (d < best) { best = d; out = []; }
      out.push(item);
    }
    return out;
  }

  private typeNamed(file: string, full: string): Type | null {
    const { language, aliases } = this.files.get(file)!;
    const seen = this.nearest(file, this.types.get(`${language} ${full}`) ?? []);
    if (seen.length === 1) return seen[0]!;
    if (seen.length > 1) return null;
    // Kotlin: a name an import gives (`import a.Outer.Inner`, `import a.B as C`).
    const [first = "", ...rest] = full.split(".");
    const path = aliases.get(first)?.split(".");
    return path ? this.imported(language, path, rest) : null;
  }

  /** The type a whole import path names, or the one at `rest` inside it. */
  private imported(language: string, path: readonly string[], rest: readonly string[] = []): Type | null {
    for (let i = path.length - 1; i >= 0; i--) {
      const hit = (this.types.get(`${language} ${[...path.slice(i), ...rest].join(".")}`) ?? [])
        .filter((t) => this.spaces.get(t.file)!.name === path.slice(0, i).join("."));
      if (hit.length === 1) return hit[0]!;
    }
    return null;
  }

  /** The type `path` means in `scope`: a type nested in one of the enclosing types first. */
  private findType(file: string, scope: string | null, path: readonly string[], depth = 0): Type | null {
    if (depth > 12) return null;
    const name = path.join(".");
    for (let outer = scope; outer; outer = outer.includes(".") ? outer.slice(0, outer.lastIndexOf(".")) : null) {
      const hit = this.typeNamed(file, `${outer}.${name}`);
      if (hit) return this.unalias(hit, depth);
    }
    const direct = this.typeNamed(file, name);
    if (direct) return this.unalias(direct, depth);
    if (path.length < 2) return null;
    // `Alias.Inner`, or `Module.Type`.
    const head = this.findType(file, scope, path.slice(0, 1), depth + 1);
    if (head) return head.full === path[0] ? null : this.findType(head.file, null, [...head.full.split("."), ...path.slice(1)], depth + 1);
    return this.files.get(file)!.imports.includes(path[0]!) ? this.findType(file, null, path.slice(1), depth + 1) : null;
  }

  private unalias(type: Type, depth = 0): Type | null {
    if (type.kind !== "typealias") return type;
    const to = type.alias;
    if (to?.k !== "type") return null;
    return this.findType(to.file, to.scope, to.path, depth + 1);
  }

  /** The type whose body `scope` is, in this file. */
  private enclosing(file: string, scope: string): Type | null {
    return this.byPart.get(`${file} ${scope}`) ?? this.findType(file, null, scope.split("."));
  }

  // ---- following ------------------------------------------------------------------------------------------------

  private follow(ref: TypedRef): Value {
    const known = this.known.get(ref);
    if (known) return known;
    this.known.set(ref, NOTHING);
    const value = this.read(ref);
    this.known.set(ref, value);
    return value;
  }

  private named(type: Type | null): Value {
    return type ? { type, symbol: type.id } : NOTHING;
  }

  private read(ref: TypedRef): Value {
    switch (ref.k) {
      case "type": return this.named(this.findType(ref.file, ref.scope, ref.path));
      case "self": return { type: this.enclosing(ref.file, ref.scope), symbol: null };
      case "super": return { type: this.enclosing(ref.file, ref.scope), symbol: null };
      case "member": {
        const of = this.follow(ref.of).type;
        return (of && this.member(ref.of.k === "super" ? null : of, of.supers, ref.name, ref.call, this.fileOf(ref))) ?? NOTHING;
      }
      case "name": return this.name(ref);
    }
  }

  private fileOf(ref: TypedRef): string {
    let at = ref;
    while (at.k === "member") at = at.of;
    return at.file;
  }

  private name(ref: Extract<TypedRef, { k: "name" }>): Value {
    const { file, scope, name, call } = ref;
    if (ref.on) {
      const on = this.follow(ref.on).type;
      // Not knowing the receiver, a function could be its own as well as one of ours.
      if (!on) { if (!/^\p{Lu}/u.test(name)) return NOTHING; }
      else { const hit = this.member(on, on.supers, name, call, file); if (hit) return hit; }
    }
    for (let outer = scope; outer; outer = outer.includes(".") ? outer.slice(0, outer.lastIndexOf(".")) : null) {
      const type = this.enclosing(file, outer);
      const hit = type && this.member(type, type.supers, name, call, file);
      if (hit) return hit;
    }
    const facts = this.files.get(file)!;
    if (facts.props.has(name)) return call ? NOTHING : this.held(facts.props.get(name)!);
    if (call) {
      const path = facts.aliases.get(name);
      const real = path?.slice(path.lastIndexOf(".") + 1) ?? name;
      // `import a.Tools.join`: a function of an object, or of a type's companion.
      const home = path ? this.imported(facts.language, path.split(".").slice(0, -1).filter((part) => part !== "Companion")) : null;
      const inside = home && this.member(home, home.supers, real, call, file);
      if (inside) return inside;
      const all = this.funcs.get(`${facts.language} ${real}`) ?? [];
      const near = this.nearest(file, path && real !== name ? all.filter((f) => `${this.spaces.get(f.file)!.name}.${real}` === path) : all.filter((f) => fits(f.params, call, facts.language)));
      if (near.length > 0) return this.called(near, file);
    } else {
      // A top-level value of the module.
      const homes = (this.values.get(`${facts.language} ${name}`) ?? []).filter((at) => this.distance(file, { file: at, hidden: false, full: name }) !== null);
      if (homes.length === 1) return this.held(this.files.get(homes[0]!)!.props.get(name)!);
    }
    return this.named(this.findType(file, scope, [name]));
  }

  private held(ref: TypedRef | null): Value {
    return ref ? { type: this.follow(ref).type, symbol: null } : NOTHING;
  }

  /** The one symbol a set of overloads is, or nothing. */
  private called(funcs: readonly Func[], file: string): Value {
    const ids = (list: readonly Func[]) => new Set(list.map((f) => `symbol:${f.file}#${f.full}`));
    let list = funcs;
    if (ids(list).size > 1) list = funcs.filter((f) => !f.extension);
    if (ids(list).size !== 1) list = funcs.filter((f) => f.file === file);
    if (ids(list).size !== 1) return NOTHING;
    const returns = new Set(list.map((f) => f.returns && this.follow(f.returns).type));
    return { type: returns.size === 1 ? [...returns][0]! : null, symbol: [...ids(list)][0]! };
  }

  /** `name` in a type or what it inherits; null when none of them has it. `own` null: only what it inherits. */
  private member(own: Type | null, supers: readonly TypedRef[], name: string, call: CallArgs | null, file: string, seen = new Set<Type>()): Value | null {
    if (own) {
      if (seen.has(own)) return null;
      seen.add(own);
      if (call) {
        const funcs = (own.funcs.get(name) ?? []).filter((f) => (!f.hidden || f.file === file) && fits(f.params, call, this.files.get(file)!.language));
        if (funcs.length > 0) return this.called(funcs, file);
      }
      if (own.props.has(name)) return call ? NOTHING : this.held(own.props.get(name)!);
      const nested = /^\p{Lu}/u.test(name) ? this.typeNamed(file, `${own.full}.${name}`) : null;
      if (nested) return this.named(this.unalias(nested));
    }
    for (const ref of supers) {
      const type = this.follow(ref).type;
      const hit = type && this.member(type, type.supers, name, call, file, seen);
      if (hit) return hit;
    }
    return null;
  }
}

/** Whether a call can be of a function with these parameters. */
function fits(params: readonly Param[], { labels, trailing }: CallArgs, language: string): boolean {
  const needed = (p: Param): boolean => !p.optional && !p.variadic;
  if (language === "kotlin") { // by place, then by name in any order; a closure after the call is the last parameter
    const named = labels.filter((l) => l !== null);
    const placed = labels.length - named.length;
    if (placed > params.length && !params.some((p) => p.variadic)) return false;
    if (named.some((l) => !params.some((p) => p.label === l))) return false;
    const open = params.filter((p, i) => i >= placed && needed(p) && !(named as Array<string | null>).includes(p.label));
    return open.length === 0 || (trailing && open.length === 1 && open[0] === params[params.length - 1])
      || params.some((p) => p.variadic);
  }
  let at = 0;
  let missing = 0;
  for (const label of labels) {
    if (label === null && params[at - 1]?.variadic) continue;
    for (; at < params.length && params[at]!.label !== label; at++) if (needed(params[at]!)) missing++;
    if (at++ >= params.length) return false;
  }
  missing += params.slice(at).filter(needed).length;
  return missing === 0 || trailing;
}
