// TypeScript / JavaScript code → graph, via the TypeScript compiler API (per-file
// AST, no full type-check Program — fast and dependency-light). Produces the same
// canonical CGData as the Swift code scanner: file/symbol nodes with
// contains/imports/inherits/implements edges.
//
// Deterministic: files and members are processed in sorted order, so the output is
// stable across runs (safe for the idempotent `update` pipeline).
//
// This file walks the tree and builds the graph. What a name refers to is decided per language: `callResolver`
// (JavaScript/TypeScript), `pythonResolver`, `rustScanner` and `typedResolver` (Swift, Kotlin).

import ts from "typescript";
import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { join, extname, relative, resolve } from "node:path";
import type { CGData, CGEdge, CGNode, CGNodeKind } from "../models.js";
import { EXCLUDED_DIRS } from "../exclusions.js";
import { loadScipIndex, parseScipJson } from "./scipScanner.js";
import { LINE_SCANNED_EXTS, countLines, lineScannedLanguage, scanFileByLines } from "./lineScanner.js";
import { SymbolResolver, readFileFacts, type FileFacts } from "./callResolver.js";
import { ModuleResolver } from "./moduleResolver.js";
import { OwnFiles } from "./gitFiles.js";
import { PythonResolver } from "./pythonResolver.js";
import { RustResolver, readRustFile, type RustFile } from "./rustScanner.js";
import { TYPED_EXTS, readTypedFile, type TypedFile } from "./typedScanner.js";
import { TypedResolver } from "./typedResolver.js";

// .mjs/.cjs belong here: `language()` below already maps them to javascript,
// but omitting them from discovery made every ESM-only tree (the whole Node
// server under extension/) scan to 0 nodes.
const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
// Dotted dirs (.git, .graphkit) are covered by the walk's startsWith(".") check.
const SKIP_DIRS = EXCLUDED_DIRS;
export interface CodeScanStats {
  /** Code files the walk collected (at most `limit`). */
  files: number;
  /** The file limit in force for this scan. */
  limit: number;
  /** True when the walk stopped at `limit` with more eligible files left. */
  truncated: boolean;
}

/**
 * Scan `root` into a code graph. When `opts.scipIndex` is set, prefer the
 * higher-fidelity SCIP index (parsed via `parseScipJson`/`loadScipIndex`) over the
 * tree-sitter walk; otherwise fall back to the existing TypeScript-compiler-API scan.
 */
export async function scanCode(
  root: string,
  opts: { maxFiles?: number; maxFileBytes?: number; scipIndex?: string; calls?: boolean } = {},
): Promise<CGData> {
  return (await scanCodeWithStats(root, opts)).graph;
}

/** `scanCode`, plus whether the file limit cut the walk short. */
export async function scanCodeWithStats(
  root: string,
  opts: { maxFiles?: number; maxFileBytes?: number; scipIndex?: string; calls?: boolean } = {},
): Promise<{ graph: CGData; stats: CodeScanStats }> {
  const maxFiles = opts.maxFiles ?? 20000;
  // `calls: false` leaves out every `calls` edge (the largest kind by far); the other edges are unchanged.
  const includeCalls = opts.calls !== false;
  if (opts.scipIndex) {
    const json = await loadScipIndex(opts.scipIndex);
    // The SCIP path does not walk the tree, so no file limit applies to it.
    return { graph: parseScipJson(json), stats: { files: 0, limit: maxFiles, truncated: false } };
  }

  const maxFileBytes = opts.maxFileBytes ?? 1_000_000;
  const rootAbs = resolve(root);

  const { files: collected, truncated } = collectCodeFiles(rootAbs, maxFiles, maxFileBytes);
  // Split by who can parse them: the compiler API only understands the TS/JS
  // family, so the other languages have readers of their own.
  // An import may only point at a file the walk collected: it skips links, oversize, .d.ts and files past the limit.
  const collectedRel = new Set(collected.map((f) => relative(rootAbs, f)));
  const rustFiles = collected.filter((f) => extname(f) === ".rs");
  const typedFiles = collected.filter((f) => TYPED_EXTS.has(extname(f).toLowerCase()));
  const lineFiles = collected.filter((f) => lineScannedLanguage(f) !== null);
  const files = collected.filter((f) => CODE_EXTS.has(extname(f)));
  const nodes: CGNode[] = [];
  const edges: CGEdge[] = [];
  const seenEdge = new Set<string>();
  // Node ids must be unique. The Swift reference builder guards this explicitly
  // (`guard !nodeIds.contains(id) else { continue }` in StructureGraphBuilder);
  // pushing unconditionally produced duplicate ids for ordinary input — a Swift
  // `extension X` beside `struct X`, or two `func` overloads, collide on
  // `symbol:<file>#<name>`. Consumers dedupe first-wins, so the extras were
  // silently discarded rather than reported. Doubling as the module-node
  // membership test also removes an O(n^2) rescan of the whole node array.
  const nodeIds = new Set<string>();
  const pushNode = (node: CGNode): boolean => {
    if (nodeIds.has(node.id)) return false;
    nodeIds.add(node.id);
    nodes.push(node);
    return true;
  };

  const addEdge = (fromId: string, toId: string, kind: CGEdge["kind"], confidence: CGEdge["confidence"]) => {
    if (fromId === toId) return;
    const key = `${fromId}→${toId}:${kind}`;
    if (seenEdge.has(key)) return;
    seenEdge.add(key);
    edges.push({ fromId, toId, kind, confidence });
  };
  const hasNode = (id: string) => nodeIds.has(id);
  const modules = new ModuleResolver(rootAbs, collectedRel);
  const facts = new Map<string, FileFacts>();

  for (const file of files) {
    const rel = relative(rootAbs, file);
    const fileId = `file:${rel}`;
    const language = [".js", ".jsx", ".mjs", ".cjs"].includes(extname(file)) ? "javascript" : "typescript";
    // `source_file` is the canonical key: the merge step's module-affinity and path-mention lookups read it, as do
    // Swift's StructureGraphBuilder and the SCIP scanner. `path` is kept as a legacy alias.
    // `loc` is set after the read, on the node already pushed: an unreadable file keeps its node without `loc`, and the
    // file is read only once.
    const fileNode: CGNode = {
      id: fileId,
      title: rel.split("/").pop() ?? rel,
      kind: "file",
      metadata: { source_file: rel, path: rel, language },
    };
    pushNode(fileNode);

    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    fileNode.metadata["loc"] = String(countLines(text));
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, /*setParentNodes*/ true);
    for (const stmt of sf.statements) emitDeclaration(stmt, fileId, rel, pushNode, addEdge);
    const read = readFileFacts({ sf, rel, resolveModule: (spec) => modules.resolve(file, spec), hasNode, includeCalls });
    facts.set(rel, read);
    for (const target of read.imports) addEdge(fileId, `file:${target}`, "imports", "EXTRACTED");
    // A lazy import is a dependency, but not an import edge: it is how a cycle is broken, and cycle checks count imports.
    for (const target of read.lazyImports) addEdge(fileId, `file:${target}`, "dependsOn", "EXTRACTED");
  }

  // Every file is read, so a name can be followed across files. One that leads to no symbol here gets no edge.
  const symbols = new SymbolResolver(facts, hasNode);
  for (const { calls, classes } of facts.values()) {
    for (const [classId, info] of classes) {
      for (const [kind, refs] of [["inherits", info.extends], ["implements", info.implements]] as const) {
        for (const ref of refs) {
          const target = symbols.symbol(ref);
          if (target) addEdge(classId, target, kind, "INFERRED");
        }
      }
    }
    for (const { fromId, ref } of calls) {
      const target = symbols.symbol(ref);
      if (target) addEdge(fromId, target, "calls", "INFERRED");
    }
  }

  // ---- Python -------------------------------------------------------------
  // Read once up front: a file that cannot be read gets no node, so an import of it must not resolve to one.
  const lineScanned = lineFiles.flatMap((file) => {
    const structure = scanFileByLines(file);
    return structure ? [{ file, structure }] : [];
  });
  const python = new PythonResolver(rootAbs, new Map(lineScanned
    .filter(({ structure }) => structure.language === "python")
    .map(({ file, structure }) => [relative(rootAbs, file), structure.bindings])), hasNode);
  for (const { file, structure } of lineScanned) {
    const rel = relative(rootAbs, file);
    const fileId = `file:${rel}`;
    pushNode({
      id: fileId,
      title: rel.split("/").pop() ?? rel,
      kind: "file",
      metadata: { source_file: rel, path: rel, language: structure.language, loc: String(structure.loc) },
    });
    for (const symbol of structure.symbols) {
      const id = `symbol:${rel}#${symbol.name}`;
      if (!pushNode({
        id,
        title: symbol.name,
        kind: symbol.kind === "function" ? "function" : "other",
        metadata: { source_file: rel, path: rel, symbolKind: symbol.kind,
                    line: `L${symbol.line}` },
      })) continue;
      addEdge(fileId, id, "contains", "EXTRACTED");
    }
    for (const module of structure.imports) {
      // A Python import of a module in the scanned tree points at that file, so import cycles and unused files are
      // visible in the graph. Anything else (the standard library, packages) is a name, not a
      // path: the edge points at a synthetic module node, the same shape an unresolved TS/JS import takes.
      const local = structure.language === "python" ? python.module(rel, module) : null;
      if (local) {
        addEdge(fileId, `file:${local}`, "imports", "EXTRACTED");
        continue;
      }
      const moduleId = `module:${module}`;
      pushNode({ id: moduleId, title: module, kind: "other",
                 metadata: { module, language: structure.language } });
      addEdge(fileId, moduleId, "imports", "EXTRACTED");
    }
    // `from pkg import mod` names the module, not only its package.
    for (const { module, name } of structure.bindings.names.values()) {
      const target = name === null ? null : python.submodule(rel, module, name);
      if (target) addEdge(fileId, `file:${target}`, "imports", "EXTRACTED");
    }
  }

  if (includeCalls) for (const { file, structure } of lineScanned) {
    const rel = relative(rootAbs, file);
    for (const call of structure.calls) {
      const fromId = `symbol:${rel}#${call.from}`;
      const target = nodeIds.has(fromId) ? python.call(rel, call) : null;
      if (target) addEdge(fromId, target, "calls", "INFERRED");
    }
  }

  addRust(rootAbs, rustFiles, includeCalls, pushNode, addEdge, hasNode);
  addTyped(rootAbs, typedFiles, includeCalls, pushNode, addEdge, hasNode);

  return {
    graph: { nodes, edges, layers: [], tour: [] },
    stats: { files: collected.length, limit: maxFiles, truncated },
  };
}

type PushNode = (node: CGNode) => boolean;
type AddEdge = (from: string, to: string, kind: CGEdge["kind"], confidence: CGEdge["confidence"]) => void;

function addRust(rootAbs: string, files: readonly string[], includeCalls: boolean, pushNode: PushNode, addEdge: AddEdge, hasNode: (id: string) => boolean): void {
  const read = new Map<string, RustFile>();
  for (const file of files) {
    const rel = relative(rootAbs, file);
    const rust = readRustFile(file);
    if (!rust) continue;
    read.set(rel, rust);
    const fileId = `file:${rel}`;
    pushNode({ id: fileId, title: rel.split("/").pop() ?? rel, kind: "file", metadata: { source_file: rel, path: rel, language: "rust", loc: String(rust.loc) } });
    // Types first: a method hangs off its type, which may be declared below the `impl`.
    for (const symbol of [...rust.symbols].sort((a, b) => Number(a.kind === "method") - Number(b.kind === "method"))) {
      const id = `symbol:${rel}#${symbol.name}`;
      const kind: CGNodeKind = symbol.kind === "function" ? "function" : symbol.kind === "method" || symbol.kind === "trait" ? "symbol" : "classType";
      if (!pushNode({ id, title: symbol.name, kind, metadata: { source_file: rel, path: rel, symbolKind: symbol.kind, line: `L${symbol.line}` } })) continue;
      const parentId = `symbol:${rel}#${symbol.parent}`;
      addEdge(symbol.parent && hasNode(parentId) ? parentId : fileId, id, "contains", "EXTRACTED");
    }
  }
  const resolver = new RustResolver(rootAbs, read, hasNode);
  for (const [rel, rust] of read) {
    const fileId = `file:${rel}`;
    const symbolOf = (path: readonly string[]): string | null => {
      const target = resolver.resolve(rel, path);
      return target?.symbol ? `symbol:${target.file}#${target.symbol}` : null;
    };
    const children = new Set<string>();
    for (const m of rust.modules) {
      const child = resolver.child(rel, m.name);
      if (!child) continue;
      children.add(child);
      addEdge(fileId, `file:${child}`, "contains", "EXTRACTED");
    }
    for (const use of rust.uses) {
      const target = resolver.resolve(rel, use.path);
      // A parent using its own module is already linked by `contains`. As an import edge it would make a cycle with every
      // `use super::…`, which is ordinary Rust and not a fault.
      if (target) { if (!children.has(target.file)) addEdge(fileId, `file:${target.file}`, "imports", "EXTRACTED"); continue; }
      const crate = use.path[0];
      if (!crate || ["crate", "self", "super"].includes(crate) || !/^[a-z_]/.test(crate)) continue;
      pushNode({ id: `module:${crate}`, title: crate, kind: "other", metadata: { module: crate, language: "rust" } });
      addEdge(fileId, `module:${crate}`, "imports", "EXTRACTED");
    }
    for (const { type, trait } of rust.impls) {
      const from = symbolOf([type]);
      const to = symbolOf(trait);
      if (from && to) addEdge(from, to, "implements", "EXTRACTED");
    }
    if (includeCalls) for (const call of rust.calls) {
      const from = `symbol:${rel}#${call.from}`;
      const to = hasNode(from) ? symbolOf(call.path) : null;
      if (to) addEdge(from, to, "calls", "INFERRED");
    }
  }
}

function addTyped(rootAbs: string, files: readonly string[], includeCalls: boolean, pushNode: PushNode, addEdge: AddEdge, hasNode: (id: string) => boolean): void {
  const read = new Map<string, TypedFile>();
  for (const file of files) {
    const rel = relative(rootAbs, file);
    const facts = readTypedFile(file, rel);
    if (!facts) continue;
    read.set(rel, facts);
    const { language } = facts;
    const fileId = `file:${rel}`;
    pushNode({ id: fileId, title: rel.split("/").pop() ?? rel, kind: "file", metadata: { source_file: rel, path: rel, language, loc: String(facts.loc) } });
    const add = (full: string, owner: string | null, kind: CGNodeKind, symbolKind: string, line: number): void => {
      const id = `symbol:${rel}#${full}`;
      if (!pushNode({ id, title: full, kind, metadata: { source_file: rel, path: rel, symbolKind, line: `L${line}` } })) return;
      const ownerId = `symbol:${rel}#${owner}`;
      addEdge(owner && hasNode(ownerId) ? ownerId : fileId, id, "contains", "EXTRACTED");
    };
    // Types before their extensions, and both before the functions that hang off them.
    const types = [...facts.types].sort((a, b) => Number(a.kind === "extension") - Number(b.kind === "extension"));
    for (const t of types) {
      add(t.full, t.full.includes(".") ? t.full.slice(0, t.full.lastIndexOf(".")) : null, ["protocol", "interface", "extension", "typealias"].includes(t.kind) ? "symbol" : "classType", t.kind, t.line);
    }
    for (const f of facts.funcs) add(f.full, f.owner, f.owner ? "symbol" : "function", f.owner ? "method" : "function", f.line);
    for (const module of facts.imports) {
      pushNode({ id: `module:${module}`, title: module, kind: "other", metadata: { module, language } });
      addEdge(fileId, `module:${module}`, "imports", "EXTRACTED");
    }
  }
  if (!includeCalls || read.size === 0) return;
  const resolver = new TypedResolver(rootAbs, read);
  for (const [rel, { calls }] of read) for (const { from, ref } of calls) {
    const fromId = `symbol:${rel}#${from}`;
    const to = hasNode(fromId) ? resolver.symbol(ref) : null;
    if (to && hasNode(to)) addEdge(fromId, to, "calls", "INFERRED");
  }
}

/** `L<n>`: the 1-based line a declaration starts on (the same form the line and SCIP scanners write), so a reader
 *  of the graph can open the symbol instead of the top of its file. */
function lineOf(node: ts.Node): string {
  const sf = node.getSourceFile();
  return `L${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`;
}

function emitDeclaration(
  stmt: ts.Statement,
  fileId: string,
  rel: string,
  pushNode: PushNode,
  addEdge: AddEdge,
): void {
  const addSymbol = (name: string, kind: CGNodeKind, symbolKind: string, at: ts.Node): string => {
    const id = `symbol:${rel}#${name}`;
    // A duplicate is skipped whole — no second node, no repeated name binding,
    // no repeated containment edge — mirroring the Swift builder's `continue`.
    if (pushNode({ id, title: name, kind, metadata: { source_file: rel, path: rel, symbolKind, line: lineOf(at) } })) {
      addEdge(fileId, id, "contains", "EXTRACTED");
    }
    return id;
  };

  if (ts.isFunctionDeclaration(stmt) && stmt.name) {
    addSymbol(stmt.name.text, "function", "function", stmt);
  } else if (ts.isClassDeclaration(stmt) && stmt.name) {
    const classId = addSymbol(stmt.name.text, "classType", "class", stmt);
    // Methods → symbols owned by the class.
    for (const member of stmt.members) {
      if (ts.isMethodDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
        const mId = `symbol:${rel}#${stmt.name.text}.${member.name.text}`;
        if (pushNode({ id: mId, title: `${stmt.name.text}.${member.name.text}`, kind: "symbol", metadata: { source_file: rel, path: rel, symbolKind: "method", line: lineOf(member) } })) {
          addEdge(classId, mId, "contains", "EXTRACTED");
        }
      }
    }
  } else if (ts.isInterfaceDeclaration(stmt)) {
    addSymbol(stmt.name.text, "symbol", "interface", stmt);
  } else if (ts.isVariableStatement(stmt)) {
    // `const f = () => {}` / `const f = function(){}` → function symbol.
    for (const decl of stmt.declarationList.declarations) {
      if (
        ts.isIdentifier(decl.name) &&
        decl.initializer &&
        (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
      ) {
        addSymbol(decl.name.text, "function", "function", decl);
      }
    }
  }
}

function collectCodeFiles(
  root: string,
  maxFiles: number,
  maxFileBytes: number,
): { files: string[]; truncated: boolean } {
  const out: string[] = [];
  // Set when an eligible file is found beyond `maxFiles`: that is the only
  // signal that files were left out, so the walk keeps going until it sees one.
  let truncated = false;
  const own = new OwnFiles(root);
  const walk = (dir: string) => {
    if (truncated) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (truncated) return;
      if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      let st;
      try {
        // Links are skipped: a link can point outside the repository, and a link back to a parent never ends.
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (!own.enter(full)) continue;
        walk(full);
        own.leave(full);
      } else if (st.isFile() && (CODE_EXTS.has(extname(full)) || LINE_SCANNED_EXTS.has(extname(full).toLowerCase()) || TYPED_EXTS.has(extname(full).toLowerCase()) || name.endsWith(".rs"))
               && st.size <= maxFileBytes && !name.endsWith(".d.ts") && own.has(full)) {
        if (out.length >= maxFiles) {
          truncated = true;
          return;
        }
        out.push(full);
      }
    }
  };
  walk(root);
  return { files: out.sort(), truncated };
}
