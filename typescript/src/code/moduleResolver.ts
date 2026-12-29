// Import specifier → the scanned file it names. Only files the walk collected can be a target, so the answer comes from
// that set and never from the disk; the small config files that define aliases are the only reads.

import ts from "typescript";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";

const RESOLVE_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
// Emitted JavaScript ending → the TypeScript source endings it can come from, in priority order.
const EMITTED_TO_SOURCE = new Map<string, string[]>([
  [".js", [".ts", ".tsx"]],
  [".jsx", [".tsx"]],
  [".mjs", [".mts"]],
  [".cjs", [".cts"]],
]);
const MAX_CONFIG_BYTES = 1_000_000;

/** One alias rule: `pattern` has at most one `*`, `targets` are absolute with the same `*`. */
interface Alias {
  pattern: string;
  targets: string[];
}

function matchAlias(pattern: string, spec: string): string | null {
  const star = pattern.indexOf("*");
  if (star < 0) return pattern === spec ? "" : null;
  const head = pattern.slice(0, star);
  const tail = pattern.slice(star + 1);
  return spec.length >= head.length + tail.length && spec.startsWith(head) && spec.endsWith(tail)
    ? spec.slice(head.length, spec.length - tail.length) : null;
}

/** Every path string in a package.json `imports`/`exports` value (conditions nest; the order is the file's). */
function targetStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(targetStrings);
  return value && typeof value === "object" ? Object.values(value).flatMap(targetStrings) : [];
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    if (statSync(path).size > MAX_CONFIG_BYTES) return null;
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export class ModuleResolver {
  private aliases = new Map<string, Alias[]>(); // folder → its own rules
  private packages: Map<string, string> | null = null; // workspace package name → folder

  /** `scanned`: repo-relative paths of the collected files. */
  constructor(private root: string, private scanned: ReadonlySet<string>) {}

  /** The repo-relative file `spec` names when imported from `fromFile` (absolute), or null for a package or a file not scanned. */
  resolve(fromFile: string, spec: string): string | null {
    if (spec.startsWith(".")) return this.file(resolve(dirname(fromFile), spec));
    // The nearest folder with a matching rule wins, as for the compiler and Node.
    for (let dir = dirname(fromFile); ; dir = dirname(dir)) {
      for (const alias of this.rulesOf(dir)) {
        const middle = matchAlias(alias.pattern, spec);
        if (middle === null) continue;
        for (const target of alias.targets) {
          const hit = this.file(target.replace("*", () => middle));
          if (hit) return hit;
        }
      }
      if (dir === this.root || dirname(dir) === dir) break;
    }
    return this.workspacePackage(spec);
  }

  /** The scanned file at an absolute import path: the source of an emitted name first, then with an ending, then `index`. */
  private file(base: string): string | null {
    const emitted = extname(base);
    const stem = base.slice(0, base.length - emitted.length);
    for (const candidate of [
      ...(EMITTED_TO_SOURCE.get(emitted) ?? []).map((e) => stem + e),
      base,
      ...RESOLVE_EXTS.map((e) => base + e),
      ...RESOLVE_EXTS.map((e) => join(base, "index" + e)),
    ]) {
      const rel = relative(this.root, candidate);
      if (this.scanned.has(rel)) return rel;
    }
    return null;
  }

  private rulesOf(dir: string): Alias[] {
    const known = this.aliases.get(dir);
    if (known) return known;
    const out: Alias[] = [];
    this.aliases.set(dir, out);
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { return out; }
    // Every tsconfig*.json counts: a Vite project keeps `paths` in tsconfig.app.json.
    for (const name of names.filter((n) => /^(tsconfig.*|jsconfig)\.json$/.test(n)).sort()) out.push(...tsconfigAliases(join(dir, name)));
    const imports = names.includes("package.json") ? readJson(join(dir, "package.json"))?.["imports"] : undefined;
    if (imports && typeof imports === "object") {
      for (const [pattern, value] of Object.entries(imports)) {
        out.push({ pattern, targets: targetStrings(value).filter((t) => t.startsWith("./")).map((t) => join(dir, t)) });
      }
    }
    return out;
  }

  /** `@scope/pkg` or `@scope/pkg/sub`, when that package is part of the scanned tree (a monorepo). */
  private workspacePackage(spec: string): string | null {
    const [a = "", b = ""] = spec.split("/");
    const name = spec.startsWith("@") ? `${a}/${b}` : a;
    const dir = this.workspacePackages().get(name);
    if (!dir) return null;
    const sub = spec.slice(name.length + 1);
    const pkg = readJson(join(dir, "package.json")) ?? {};
    const exported = pkg["exports"] as Record<string, unknown> | string | undefined;
    const entry = sub && exported && typeof exported === "object" ? exported[`./${sub}`]
      : sub ? undefined
      : [pkg["source"], exported && typeof exported === "object" ? exported["."] ?? exported : exported, pkg["module"], pkg["main"]];
    const candidates = [...targetStrings(entry).filter((t) => !t.includes("*")), ...(sub ? [sub, `src/${sub}`] : ["src/index", "index"])];
    for (const c of candidates) {
      const hit = this.file(join(dir, c));
      if (hit) return hit;
    }
    return null;
  }

  private workspacePackages(): Map<string, string> {
    if (this.packages) return this.packages;
    const out = this.packages = new Map<string, string>();
    const seen = new Set<string>();
    for (const rel of this.scanned) {
      for (let dir = dirname(rel); !seen.has(dir); dir = dirname(dir)) {
        seen.add(dir);
        const manifest = join(this.root, dir, "package.json");
        const name = existsSync(manifest) ? readJson(manifest)?.["name"] : undefined;
        if (typeof name === "string" && !out.has(name)) out.set(name, join(this.root, dir));
      }
    }
    return out;
  }
}

function tsconfigAliases(path: string): Alias[] {
  const read = ts.readConfigFile(path, (p) => statSync(p).size > MAX_CONFIG_BYTES ? undefined : ts.sys.readFile(p));
  if (read.error || !read.config) return [];
  // The host lists no files: only the options (with `extends` followed) are wanted.
  const host = { ...ts.sys, readDirectory: () => [] };
  const { options } = ts.parseJsonConfigFileContent(read.config, host, dirname(path));
  const base = options.baseUrl ?? (options["pathsBasePath"] as string | undefined) ?? dirname(path);
  const out = Object.entries(options.paths ?? {}).map(([pattern, targets]) => ({ pattern, targets: targets.map((t) => resolve(base, t)) }));
  if (options.baseUrl) out.push({ pattern: "*", targets: [join(options.baseUrl, "*")] });
  return out;
}
