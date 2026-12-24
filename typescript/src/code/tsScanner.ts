// TypeScript / JavaScript code → graph, via the TypeScript compiler API (per-file
// AST, no full type-check Program — fast and dependency-light). Produces the same
// canonical CGData as the Swift code scanner: file/symbol nodes with
// contains/imports/inherits/implements edges.
//
// Deterministic: files and members are processed in sorted order, so the output is
// stable across runs (safe for the idempotent `update` pipeline).
//
// Not yet covered (parity gap with the Swift tree-sitter scanner): a call graph.
// Structural extraction (files, imports, declarations, inheritance) is implemented.

import ts from "typescript";
import { readFileSync, readdirSync, statSync, lstatSync, existsSync } from "node:fs";
import { join, extname, relative, resolve, dirname } from "node:path";
import type { CGData, CGEdge, CGNode, CGNodeKind } from "../models.js";
import { EXCLUDED_DIRS } from "../exclusions.js";
import { loadScipIndex, parseScipJson } from "./scipScanner.js";
import { LINE_SCANNED_EXTS, countLines, lineScannedLanguage, scanFileByLines } from "./lineScanner.js";

// .mjs/.cjs belong here: `language()` below already maps them to javascript,
// but omitting them from discovery made every ESM-only tree (the whole Node
// server under extension/) scan to 0 nodes.
const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
// Dotted dirs (.git, .graphkit) are covered by the walk's startsWith(".") check.
const SKIP_DIRS = EXCLUDED_DIRS;
const RESOLVE_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
// Emitted JavaScript ending → the TypeScript source endings it can come from, in priority order.
const EMITTED_TO_SOURCE = new Map<string, string[]>([
  [".js", [".ts", ".tsx"]],
  [".jsx", [".tsx"]],
  [".mjs", [".mts"]],
  [".cjs", [".cts"]],
]);

interface Heritage {
  symbolId: string;
  extendsNames: string[];
  implementsNames: string[];
}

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
  // family, so Swift/Kotlin/Python go to the line scanner instead of being
  // handed to `ts.createProgram` (which would silently produce nothing).
  // An import may only point at a file the walk collected: it skips links, oversize, .d.ts and files past the limit.
  const collectedRel = new Set(collected.map((f) => relative(rootAbs, f)));
  const files = collected.filter((f) => !lineScannedLanguage(f));
  const lineFiles = collected.filter((f) => lineScannedLanguage(f) !== null);
  const nodes: CGNode[] = [];
  const edges: CGEdge[] = [];
  const symbolIdsByName = new Map<string, string[]>(); // name → ids (for heritage resolution)
  const heritages: Heritage[] = [];
  const callSites: Array<{ fromId: string; name: string }> = [];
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
  const addSymbolName = (name: string, id: string) => {
    (symbolIdsByName.get(name) ?? symbolIdsByName.set(name, []).get(name)!).push(id);
  };

  for (const file of files) {
    const rel = relative(rootAbs, file);
    const fileId = `file:${rel}`;
    const language = [".js", ".jsx", ".mjs", ".cjs"].includes(extname(file)) ? "javascript" : "typescript";
    // `source_file` is the canonical key: the merge step's module-affinity and
  // path-mention lookups read it, as do Swift's StructureGraphBuilder and the
  // SCIP scanner. Emitting only `path` meant a code graph produced HERE fed
  // into a merge yielded zero declared-module edges and zero path mentions —
  // silently, since a missing key is indistinguishable from "no modules".
  // `path` is kept as a legacy alias; nothing in-tree reads it.
  // `loc` is set after the read, on the node already pushed: an unreadable
  // file keeps its node without `loc`, and the file is read only once.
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

    for (const stmt of sf.statements) {
      // imports → file → file (extracted)
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const target = resolveImport(file, stmt.moduleSpecifier.text, rootAbs);
        if (target && collectedRel.has(target)) addEdge(fileId, `file:${target}`, "imports", "EXTRACTED");
        continue;
      }
      emitDeclaration(stmt, fileId, rel, pushNode, addEdge, addSymbolName, heritages);
    }
    if (includeCalls) collectCalls(sf, rel, nodeIds, callSites);
  }

  // Resolve call sites against collected symbol names (name-based, no type info):
  // a unique name match → INFERRED; an ambiguous (multi-match) name → AMBIGUOUS.
  // Calls to names with no in-repo symbol (library/builtins) are dropped.
  for (const c of callSites) {
    const targets = symbolIdsByName.get(c.name);
    if (!targets || targets.length === 0) continue;
    const confidence = targets.length === 1 ? "INFERRED" : "AMBIGUOUS";
    for (const id of targets) addEdge(c.fromId, id, "calls", confidence);
  }

  // Resolve heritage names against collected symbol names (name-based → inferred).
  for (const h of heritages) {
    for (const name of h.extendsNames) {
      for (const id of symbolIdsByName.get(name) ?? []) addEdge(h.symbolId, id, "inherits", "INFERRED");
    }
    for (const name of h.implementsNames) {
      for (const id of symbolIdsByName.get(name) ?? []) addEdge(h.symbolId, id, "implements", "INFERRED");
    }
  }

  // ---- Line-scanned languages (Swift / Kotlin / Python) -------------------
  // Python resolves its imports and calls inside the tree, so it needs the scanned file set and its own name table
  // (a Python call must never resolve to a TypeScript symbol of the same name).
  // Read once up front: a file that cannot be read gets no node, so an import of it must not resolve to one.
  const lineScanned = lineFiles.flatMap((file) => {
    const structure = scanFileByLines(file);
    return structure ? [{ file, structure }] : [];
  });
  const scannedPy = new Set(lineScanned
    .filter(({ file }) => extname(file) === ".py")
    .map(({ file }) => relative(rootAbs, file)));
  const pySymbolIdsByName = new Map<string, string[]>();
  const pyCallSites: Array<{ fromId: string; name: string }> = [];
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
      addSymbolName(symbol.name, id);
      if (structure.language === "python") {
        (pySymbolIdsByName.get(symbol.name) ?? pySymbolIdsByName.set(symbol.name, []).get(symbol.name)!).push(id);
      }
    }
    if (includeCalls) for (const call of structure.calls) pyCallSites.push({ fromId: `symbol:${rel}#${call.from}`, name: call.name });
    for (const module of structure.imports) {
      // A Python import of a module in the scanned tree points at that file, so import cycles and unused files are
      // visible in the graph. Anything else (the standard library, packages, Swift/Kotlin modules) is a name, not a
      // path: the edge points at a synthetic module node, the same shape an unresolved TS/JS import takes.
      const local = structure.language === "python" ? resolvePythonImport(file, module, rootAbs, scannedPy) : null;
      if (local) {
        addEdge(fileId, `file:${local}`, "imports", "EXTRACTED");
        continue;
      }
      const moduleId = `module:${module}`;
      pushNode({ id: moduleId, title: module, kind: "other",
                 metadata: { module, language: structure.language } });
      addEdge(fileId, moduleId, "imports", "EXTRACTED");
    }
  }

  // Python calls, resolved like the TypeScript ones: a unique name → INFERRED, several → AMBIGUOUS, none → dropped.
  for (const c of pyCallSites) {
    const targets = pySymbolIdsByName.get(c.name);
    if (!targets || !nodeIds.has(c.fromId)) continue;
    const confidence = targets.length === 1 ? "INFERRED" : "AMBIGUOUS";
    for (const id of targets) addEdge(c.fromId, id, "calls", confidence);
  }

  return {
    graph: { nodes, edges, layers: [], tour: [] },
    stats: { files: collected.length, limit: maxFiles, truncated },
  };
}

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
  pushNode: (node: CGNode) => boolean,
  addEdge: (f: string, t: string, k: CGEdge["kind"], c: CGEdge["confidence"]) => void,
  addSymbolName: (name: string, id: string) => void,
  heritages: Heritage[],
): void {
  const addSymbol = (name: string, kind: CGNodeKind, symbolKind: string, at: ts.Node): string => {
    const id = `symbol:${rel}#${name}`;
    // A duplicate is skipped whole — no second node, no repeated name binding,
    // no repeated containment edge — mirroring the Swift builder's `continue`.
    if (pushNode({ id, title: name, kind, metadata: { source_file: rel, path: rel, symbolKind, line: lineOf(at) } })) {
      addSymbolName(name, id);
      addEdge(fileId, id, "contains", "EXTRACTED");
    }
    return id;
  };

  if (ts.isFunctionDeclaration(stmt) && stmt.name) {
    addSymbol(stmt.name.text, "function", "function", stmt);
  } else if (ts.isClassDeclaration(stmt) && stmt.name) {
    const classId = addSymbol(stmt.name.text, "classType", "class", stmt);
    const h: Heritage = { symbolId: classId, extendsNames: [], implementsNames: [] };
    for (const clause of stmt.heritageClauses ?? []) {
      const names = clause.types.map((t) => (ts.isIdentifier(t.expression) ? t.expression.text : "")).filter(Boolean);
      if (clause.token === ts.SyntaxKind.ExtendsKeyword) h.extendsNames.push(...names);
      else if (clause.token === ts.SyntaxKind.ImplementsKeyword) h.implementsNames.push(...names);
    }
    heritages.push(h);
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
    const ifaceId = addSymbol(stmt.name.text, "symbol", "interface", stmt);
    const h: Heritage = { symbolId: ifaceId, extendsNames: [], implementsNames: [] };
    for (const clause of stmt.heritageClauses ?? []) {
      const names = clause.types.map((t) => (ts.isIdentifier(t.expression) ? t.expression.text : "")).filter(Boolean);
      if (clause.token === ts.SyntaxKind.ExtendsKeyword) h.extendsNames.push(...names);
    }
    heritages.push(h);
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

/** The called name from a CallExpression target: `foo()`→"foo", `o.bar()`→"bar". */
function calleeName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

/**
 * The symbol id `emitDeclaration` gives a declaration node, or null when it gives none. Only top-level functions,
 * top-level `const f = () => …` and methods of top-level classes get a node; a nested declaration has none, so a
 * call inside it must be attributed to the nearest enclosing declaration that does.
 */
function ownerIdOf(node: ts.Node, rel: string): string | null {
  if (ts.isFunctionDeclaration(node) && node.name && ts.isSourceFile(node.parent)) {
    return `symbol:${rel}#${node.name.text}`;
  }
  if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && ts.isClassDeclaration(node.parent)
      && node.parent.name && ts.isSourceFile(node.parent.parent)) {
    return `symbol:${rel}#${node.parent.name.text}.${node.name.text}`;
  }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) &&
    ts.isVariableStatement(node.parent.parent) &&
    ts.isSourceFile(node.parent.parent.parent)
  ) {
    return `symbol:${rel}#${node.name.text}`;
  }
  return null;
}

/**
 * Walk a file collecting (enclosing-symbol-id, called-name) for every call inside a top-level
 * function/method/arrow-const body. `emitted` holds the ids of nodes already pushed (this file's declarations are
 * pushed before the walk), so an edge never starts at an id with no node.
 */
function collectCalls(
  sf: ts.SourceFile,
  rel: string,
  emitted: ReadonlySet<string>,
  out: Array<{ fromId: string; name: string }>,
): void {
  const visit = (node: ts.Node, enclosing: string | null): void => {
    const owner = ownerIdOf(node, rel);
    const next = owner !== null && emitted.has(owner) ? owner : enclosing;
    if (ts.isCallExpression(node) && enclosing) {
      const name = calleeName(node.expression);
      if (name) out.push({ fromId: enclosing, name });
    }
    ts.forEachChild(node, (child) => visit(child, next));
  };
  visit(sf, null);
}

/** Resolve a relative import specifier to a repo-relative file path, or null. */
function resolveImport(fromFile: string, spec: string, rootAbs: string): string | null {
  if (!spec.startsWith(".")) return null; // bare/package import — skip (intra-repo only)
  const base = resolve(dirname(fromFile), spec);
  // NodeNext projects write the emitted name (./a.js) for a source file a.ts.
  const emitted = extname(spec);
  const stem = base.slice(0, base.length - emitted.length);
  const sourceFirst = (EMITTED_TO_SOURCE.get(emitted) ?? []).map((e) => stem + e);
  const candidates = [
    ...sourceFirst,
    base,
    ...RESOLVE_EXTS.map((e) => base + e),
    ...RESOLVE_EXTS.map((e) => join(base, "index" + e)),
  ];
  for (const c of candidates) {
    try {
      if (existsSync(c) && statSync(c).isFile()) {
        const rel = relative(rootAbs, c);
        if (!rel.startsWith("..")) return rel;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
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
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && (CODE_EXTS.has(extname(full)) || LINE_SCANNED_EXTS.has(extname(full).toLowerCase()))
               && st.size <= maxFileBytes && !name.endsWith(".d.ts")) {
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
