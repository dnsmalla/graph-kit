import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { symbolFromLine, importFromLine, scanFileByLines, pythonCalls } from "../src/code/lineScanner.js";
import { scanCode } from "../src/code/tsScanner.js";
import { mergeCodeAndDoc } from "../src/build/graphMerger.js";
import { performance } from "node:perf_hooks";

function withTree(files: Record<string, string>, fn: (dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "gk-line-"));
  try {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --------------------------------------------------------------------------
// Symbol extraction — mirrors the language cases in Swift
// `FileStructureExtractor.symbol(fromLine:language:)`.
// --------------------------------------------------------------------------

test("swift declarations are recognised", () => {
  const cases: Array<[string, string, string]> = [
    ["func go() {}", "go", "function"],
    ["public final class Thing: Base {", "Thing", "class"],
    ["struct Point {", "Point", "struct"],
    ["enum Kind {", "Kind", "enum"],
    ["protocol Drawable {", "Drawable", "protocol"],
    ["extension String {", "String", "extension"],
  ];
  for (const [line, name, kind] of cases) {
    const sym = symbolFromLine(line, "swift");
    assert.equal(sym?.name, name, line);
    assert.equal(sym?.kind, kind, line);
  }
  assert.equal(symbolFromLine("let x = 1", "swift"), null);
});

test("kotlin declarations are recognised", () => {
  assert.equal(symbolFromLine("class Foo {", "kotlin")?.name, "Foo");
  assert.equal(symbolFromLine("fun bar(): Int {", "kotlin")?.kind, "function");
  assert.equal(symbolFromLine("object Singleton {", "kotlin")?.kind, "class");
  assert.equal(symbolFromLine("interface Handler {", "kotlin")?.kind, "interface");
});

test("python declarations are recognised, including async def", () => {
  assert.equal(symbolFromLine("def render(self):", "python")?.name, "render");
  assert.equal(symbolFromLine("async def main():", "python")?.name, "main");
  assert.equal(symbolFromLine("class Widget:", "python")?.kind, "class");
  // Indented (a method) still counts — the Swift AST extractor sees these too.
  assert.equal(symbolFromLine("    def helper(self):", "python")?.name, "helper");
  assert.equal(symbolFromLine("x = 1", "python"), null);
  // A `class` mentioned mid-line is not a declaration.
  assert.equal(symbolFromLine("return self.class_of(x)", "python"), null);
});

test("declaration text stops at the opening brace", () => {
  assert.equal(symbolFromLine("func go(a: Int) -> Int { return a }", "swift")?.declaration,
               "func go(a: Int) -> Int");
});

// --------------------------------------------------------------------------
// Imports
// --------------------------------------------------------------------------

test("imports are extracted per language", () => {
  assert.equal(importFromLine("import Foundation", "swift"), "Foundation");
  assert.equal(importFromLine("import UIKit // comment", "swift"), "UIKit");
  assert.equal(importFromLine("import kotlin.text.Regex", "kotlin"), "kotlin.text.Regex");
  assert.equal(importFromLine("import os", "python"), "os");
  assert.equal(importFromLine("import a.b.c", "python"), "a.b.c");
  assert.equal(importFromLine("from pkg.mod import thing", "python"), "pkg.mod");
  assert.equal(importFromLine("  # import os", "python"), null, "a comment is not an import");
  assert.equal(importFromLine("let importCount = 1", "swift"), null);
});

test("a file yields its symbols and de-duplicated imports", () => {
  return withTree(
    { "a.py": "import os\nimport os\nfrom p.q import r\n\nclass W:\n    def go(self):\n        pass\n" },
    (dir) => {
      const s = scanFileByLines(join(dir, "a.py"))!;
      assert.equal(s.language, "python");
      assert.deepEqual(s.imports, ["os", "p.q"], "duplicate import collapsed");
      assert.deepEqual(s.symbols.map((x) => x.name), ["W", "go"]);
      assert.ok(s.symbols[0]!.line > 0, "line numbers are 1-based and filled in");
    },
  );
});

test("an unreadable or unsupported file yields null rather than throwing", () => {
  return withTree({ "a.txt": "hello" }, (dir) => {
    assert.equal(scanFileByLines(join(dir, "a.txt")), null, "unsupported extension");
    assert.equal(scanFileByLines(join(dir, "missing.py")), null, "missing file");
  });
});

// --------------------------------------------------------------------------
// End to end: the languages reach the graph, and the graph feeds the merge.
//
// This is the regression that mattered — a Swift/Kotlin/Python tree scanned to
// ZERO nodes, so the plugin simply could not see it.
// --------------------------------------------------------------------------

test("swift, kotlin and python files reach the code graph", async () => {
  await withTree(
    {
      "a.swift": "import Foundation\n\nstruct Thing {\n    func go() {}\n}\n",
      "b.kt": "import kotlin.text.Regex\n\nclass Foo {\n  fun bar() {}\n}\n",
      "c.py": "import os\n\nclass Widget:\n    def render(self):\n        pass\n",
    },
    async (dir) => {
      const graph = await scanCode(dir);
      const files = graph.nodes.filter((n) => n.kind === "file").map((n) => n.title).sort();
      assert.deepEqual(files, ["a.swift", "b.kt", "c.py"]);
      for (const name of ["Thing", "go", "Foo", "bar", "Widget", "render"]) {
        assert.ok(graph.nodes.some((n) => n.title === name), `missing symbol ${name}`);
      }
      assert.ok(graph.edges.some((e) => e.kind === "imports"), "imports became edges");
      assert.ok(graph.edges.some((e) => e.kind === "contains"), "symbols hang off their file");
    },
  );
});

test("scanned file nodes carry source_file, so the merge can resolve them", async () => {
  await withTree({ "a.swift": "struct Thing {\n    func go() {}\n}\n" }, async (dir) => {
    const code = await scanCode(dir);
    const fileNode = code.nodes.find((n) => n.kind === "file")!;
    // The merge's module-affinity and path-mention lookups read `source_file`.
    // Emitting only `path` made every such lookup miss — silently, because a
    // missing key is indistinguishable from "this chunk declares no modules".
    assert.equal(fileNode.metadata["source_file"], "a.swift");

    const merged = mergeCodeAndDoc(code, { nodes: [], edges: [], layers: [], tour: [] }, [
      { id: "chunk:1", body: "", wikiLinks: [], relatedModules: ["a.swift"] },
    ]);
    assert.ok(
      merged.edges.some((e) => e.fromId === "chunk:1" && e.kind === "documents"),
      "a declared module must produce a documents edge",
    );
  });
});

// --------------------------------------------------------------------------
// Node ids must be unique.
//
// The Swift reference builder guards this explicitly; pushing unconditionally
// produced collisions on ordinary Swift input — `extension Widget` beside
// `struct Widget`, or two `func render` overloads, both land on
// `symbol:<file>#<name>`. Consumers dedupe first-wins, so the extras were
// silently discarded rather than reported, and `validate` does not check it.
// --------------------------------------------------------------------------

test("extensions and overloads do not produce duplicate node ids", async () => {
  await withTree(
    {
      "Sample.swift":
        "struct Widget {\n    func render() {}\n}\n" +
        "extension Widget {\n    func render(x: Int) {}\n}\n" +
        "extension Widget {\n    func helper() {}\n}\n",
    },
    async (dir) => {
      const graph = await scanCode(dir);
      const ids = graph.nodes.map((n) => n.id);
      assert.equal(new Set(ids).size, ids.length,
                   `duplicate ids: ${ids.filter((x, i) => ids.indexOf(x) !== i)}`);
    },
  );
});

test("typescript overloads do not produce duplicate node ids either", async () => {
  await withTree(
    { "a.ts": "export function f(x: number): string;\nexport function f(x: string): string;\n" +
              "export function f(x: any): string { return String(x); }\n" },
    async (dir) => {
      const graph = await scanCode(dir);
      const ids = graph.nodes.map((n) => n.id);
      assert.equal(new Set(ids).size, ids.length);
    },
  );
});

test("a merge chunk missing optional wire fields does not throw", () => {
  // Swift's MemoryChunk decoder defaults body/wikiLinks/relatedModules because
  // the type is a wire format between implementations. Dereferencing them raw
  // made this side die on a payload Swift merges without complaint.
  const code = { nodes: [], edges: [], layers: [], tour: [] };
  const bare = { id: "chunk:1" } as { id: string };
  assert.doesNotThrow(() => mergeCodeAndDoc(code, code, [bare]));
});

// --------------------------------------------------------------------------
// Python imports and calls inside the scanned tree.
//
// Imports used to stop at a `module:<name>` node, so `a.py` importing `b`
// never reached `b.py`: an import cycle was not a cycle in the graph, and an
// unused file looked like every other file (no file had incoming imports).
// --------------------------------------------------------------------------

const has = (g: { edges: Array<{ fromId: string; toId: string; kind: string }> }, kind: string, from: string, to: string) =>
  g.edges.some((e) => e.kind === kind && e.fromId === from && e.toId === to);

test("a python import of a scanned module points at its file; the standard library stays a module node", async () => {
  await withTree(
    {
      "shop.py": "import os\nimport utils\nfrom pkg.prices import tax\n\ndef main():\n    pass\n",
      "utils.py": "import shop\n",
      "pkg/__init__.py": "",
      "pkg/prices.py": "from . import helpers\nfrom .helpers import round2\n",
      "pkg/helpers.py": "def round2(x):\n    return x\n",
      "tests/test_shop.py": "import shop\n",
      "legacy.py": "def old():\n    pass\n",
    },
    async (dir) => {
      const g = await scanCode(dir);
      assert.ok(has(g, "imports", "file:shop.py", "file:utils.py"), "sibling module");
      assert.ok(has(g, "imports", "file:utils.py", "file:shop.py"), "the cycle back is visible");
      assert.ok(has(g, "imports", "file:shop.py", "file:pkg/prices.py"), "dotted module from the root");
      assert.ok(has(g, "imports", "file:pkg/prices.py", "file:pkg/helpers.py"), "relative from .helpers");
      assert.ok(has(g, "imports", "file:pkg/prices.py", "file:pkg/__init__.py"), "from . names the package");
      assert.ok(has(g, "imports", "file:tests/test_shop.py", "file:shop.py"), "a test reaches the root module");
      assert.ok(has(g, "imports", "file:shop.py", "module:os"), "stdlib stays a module node");
      assert.ok(!g.nodes.some((n) => n.id === "module:utils"), "no module node for a resolved import");
      assert.ok(!g.edges.some((e) => e.kind === "imports" && e.toId === "file:legacy.py"), "an unused file has no incoming import");
      const ids = new Set(g.nodes.map((n) => n.id));
      for (const e of g.edges) assert.ok(ids.has(e.fromId) && ids.has(e.toId), `dangling ${e.fromId} -> ${e.toId}`);
    },
  );
});

test("an absolute python import prefers the top-level module, then a sibling script", async () => {
  await withTree(
    {
      "utils.py": "",
      "pkg/__init__.py": "",
      "pkg/utils.py": "",
      "pkg/user.py": "import utils\n",
      "tools/run.py": "import helper\n",
      "tools/helper.py": "",
    },
    async (dir) => {
      const g = await scanCode(dir);
      assert.ok(has(g, "imports", "file:pkg/user.py", "file:utils.py"), "Python 3: `import utils` is the top-level module");
      assert.ok(!has(g, "imports", "file:pkg/user.py", "file:pkg/utils.py"));
      assert.ok(has(g, "imports", "file:tools/run.py", "file:tools/helper.py"), "a script finds its sibling");
    },
  );
});

test("python calls inside a def link to the called symbols; builtins, strings and comments do not", async () => {
  await withTree(
    {
      "shop.py":
        "import utils\n\n" +
        "def check_row(row):\n    return True\n\n" +
        "def process(rows):\n" +
        "    for r in rows:\n" +
        "        if not check_row(r):\n" +
        "            print(\"skip(r)\")  # helper()\n" +
        "    return utils.money(len(rows))\n\n" +
        "class Report:\n" +
        "    def render(self):\n" +
        "        return process([])\n\n" +
        "def helper():\n    pass\n\n" +
        "process([])\n",
      "utils.py": "def money(x):\n    return str(x)\n",
      "ui.ts": "export function money(): void {}\n",
    },
    async (dir) => {
      const g = await scanCode(dir);
      assert.ok(has(g, "calls", "symbol:shop.py#process", "symbol:shop.py#check_row"));
      assert.ok(has(g, "calls", "symbol:shop.py#process", "symbol:utils.py#money"), "a module-qualified call");
      assert.ok(has(g, "calls", "symbol:shop.py#render", "symbol:shop.py#process"), "a method calls a function");
      assert.ok(!g.edges.some((e) => e.kind === "calls" && e.toId === "symbol:shop.py#helper"), "a call in a string or comment is not a call");
      assert.ok(!g.edges.some((e) => e.kind === "calls" && e.toId === "symbol:ui.ts#money"), "python never links to a TypeScript symbol");
      assert.equal(g.edges.find((e) => e.kind === "calls" && e.toId === "symbol:utils.py#money")?.confidence, "INFERRED");
    },
  );
});

test("pythonCalls follows indentation: nested defs, class bodies and module level", () => {
  const calls = pythonCalls([
    "def outer():",
    "    a()",
    "    def inner():",
    "        b()",
    "    c()",
    "class K:",
    "    d()",
    "    def m(self):",
    "        e(1, f(2))",
    "g()",
  ]);
  assert.deepEqual(calls, [
    { from: "outer", name: "a" }, { from: "inner", name: "b" }, { from: "outer", name: "c" },
    { from: "m", name: "e" }, { from: "m", name: "f" },
  ]);
});

test("python string stripping keeps ordinary lines and escaped quotes intact", () => {
  const lines = [
    "def g():",
    '    f("a(b)", \'c\') # d()',
    "def h():",
    '    f("a\\"b(c)")',
  ];
  // Strings and the comment are removed, so only the real calls remain.
  assert.deepEqual(pythonCalls(lines), [{ from: "g", name: "f" }, { from: "h", name: "f" }]);
});

test("a python line with thousands of backslashes after an open quote scans quickly", () => {
  withTree({ "x.py": 'x = "' + "\\".repeat(5000) }, (dir) => {
    const start = performance.now();
    scanFileByLines(join(dir, "x.py"));
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 1000, `took ${elapsed.toFixed(0)} ms`);
  });
});
