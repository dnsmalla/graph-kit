// Python modules, imported names and calls → the scanned files and symbols they name.

import { dirname, join, relative } from "node:path";
import type { LineCall, PythonBindings } from "./lineScanner.js";

/**
 * The scanned file a Python import names, repo-relative, or null. `from .m import x` / `from .. import y` resolve from
 * the importing file's package; `import a.b` is absolute (Python 3 has no implicit relative imports), so it is tried from
 * the scan root first, then beside the importing file (a script run directly has its own folder on `sys.path`).
 * `a/b.py` wins over the package `a/b/__init__.py`, as in Python.
 */
export function resolvePythonImport(fromFile: string, module: string, rootAbs: string, scanned: ReadonlySet<string>): string | null {
  const dots = /^\.*/.exec(module)![0].length;
  const parts = module.slice(dots).split(".").filter(Boolean);
  let bases: string[];
  if (dots > 0) {
    let dir = dirname(fromFile);
    for (let i = 1; i < dots; i++) dir = dirname(dir);
    bases = [dir];
  } else {
    bases = [rootAbs, dirname(fromFile)];
  }
  for (const base of bases) {
    const stem = join(base, ...parts);
    for (const candidate of parts.length > 0 ? [`${stem}.py`, join(stem, "__init__.py")] : [join(stem, "__init__.py")]) {
      const rel = relative(rootAbs, candidate);
      if (!rel.startsWith("..") && scanned.has(rel)) return rel;
    }
  }
  return null;
}

export class PythonResolver {
  private scanned: ReadonlySet<string>;

  constructor(private root: string, private files: ReadonlyMap<string, PythonBindings>, private hasNode: (id: string) => boolean) {
    this.scanned = new Set(files.keys());
  }

  module(rel: string, module: string): string | null {
    return resolvePythonImport(join(this.root, rel), module, this.root, this.scanned);
  }

  /** `from pkg import mod`: the file of `pkg.mod`, when that is a module and not a name in `pkg`. */
  submodule(rel: string, module: string, name: string): string | null {
    return this.module(rel, module.endsWith(".") ? module + name : `${module}.${name}`);
  }

  /** The symbol id a call names, or null. A method of an unknown object is not guessed from its name. */
  call(rel: string, { name, receiver }: LineCall): string | null {
    if (!receiver) return this.symbol(rel, name, 0);
    if (receiver === "self" || receiver === "cls") return this.own(rel, name);
    const bound = this.files.get(rel)?.names.get(receiver);
    if (!bound) return this.own(rel, receiver) ? this.own(rel, name) : null; // `Report.render(…)` in its own file
    const file = bound.name === null ? this.module(rel, bound.module) : this.submodule(rel, bound.module, bound.name);
    if (file) return this.symbol(file, name, 0);
    // An imported class: its methods are symbols of its own file.
    const cls = bound.name === null ? null : this.symbol(rel, receiver, 0);
    return cls ? this.own(cls.slice("symbol:".length, cls.lastIndexOf("#")), name) : null;
  }

  private own(rel: string, name: string): string | null {
    const id = `symbol:${rel}#${name}`;
    return this.hasNode(id) ? id : null;
  }

  /** `name` as `rel` sees it: its own symbol, an imported one (through a package's `__init__`), or one from a star import. */
  private symbol(rel: string, name: string, depth: number): string | null {
    if (depth > 8) return null;
    const own = this.own(rel, name);
    if (own) return own;
    const bindings = this.files.get(rel);
    const bound = bindings?.names.get(name);
    if (bound) {
      const file = bound.name === null ? null : this.module(rel, bound.module);
      return file && file !== rel ? this.symbol(file, bound.name!, depth + 1) : null;
    }
    for (const star of bindings?.stars ?? []) {
      const file = this.module(rel, star);
      const hit = file && file !== rel ? this.symbol(file, name, depth + 1) : null;
      if (hit) return hit;
    }
    return null;
  }
}
