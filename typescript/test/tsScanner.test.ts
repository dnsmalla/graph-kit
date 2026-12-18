import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanCode } from "../src/code/tsScanner.js";

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "gk-code-"));
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

test("extracts files, functions, classes, methods with contains edges", async () => {
  const dir = repo({
    "util.ts": "export function helper() { return 1; }\nexport const arrow = () => 2;\n",
    "service.ts": "export class Service {\n  run() {}\n  stop() {}\n}\n",
  });
  try {
    const g = await scanCode(dir);
    const ids = new Set(g.nodes.map((n) => n.id));
    assert.ok(ids.has("file:util.ts"));
    assert.ok(ids.has("symbol:util.ts#helper"));
    assert.ok(ids.has("symbol:util.ts#arrow"), "arrow-function const becomes a function symbol");
    assert.ok(ids.has("symbol:service.ts#Service"));
    assert.ok(ids.has("symbol:service.ts#Service.run"), "method symbol");
    // file contains its top-level symbol
    assert.ok(g.edges.some((e) => e.fromId === "file:util.ts" && e.toId === "symbol:util.ts#helper" && e.kind === "contains"));
    // class contains its method
    assert.ok(g.edges.some((e) => e.fromId === "symbol:service.ts#Service" && e.toId === "symbol:service.ts#Service.run" && e.kind === "contains"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolves relative imports to file→file edges", async () => {
  const dir = repo({
    "a.ts": "import { helper } from './b';\nexport const x = helper();\n",
    "b.ts": "export function helper() { return 1; }\n",
  });
  try {
    const g = await scanCode(dir);
    assert.ok(
      g.edges.some((e) => e.fromId === "file:a.ts" && e.toId === "file:b.ts" && e.kind === "imports" && e.confidence === "EXTRACTED"),
      "relative import './b' resolves to file:b.ts",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("class extends / implements produce inherits / implements edges", async () => {
  const dir = repo({
    "base.ts": "export class Base {}\nexport interface Runnable {}\n",
    "child.ts": "import { Base, Runnable } from './base';\nexport class Child extends Base implements Runnable {}\n",
  });
  try {
    const g = await scanCode(dir);
    assert.ok(
      g.edges.some((e) => e.fromId === "symbol:child.ts#Child" && e.toId === "symbol:base.ts#Base" && e.kind === "inherits"),
      "Child inherits Base",
    );
    assert.ok(
      g.edges.some((e) => e.fromId === "symbol:child.ts#Child" && e.toId === "symbol:base.ts#Runnable" && e.kind === "implements"),
      "Child implements Runnable",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("call expressions produce calls edges between symbols", async () => {
  const dir = repo({
    "svc.ts":
      "export function helper() { return 1; }\n" +
      "export function run() { return helper(); }\n" +
      "export class C {\n  go() { return run(); }\n}\n",
  });
  try {
    const g = await scanCode(dir);
    // run() calls helper() — unique name → INFERRED
    assert.ok(
      g.edges.some((e) => e.fromId === "symbol:svc.ts#run" && e.toId === "symbol:svc.ts#helper" && e.kind === "calls" && e.confidence === "INFERRED"),
      "run → calls → helper",
    );
    // C.go() calls run()
    assert.ok(
      g.edges.some((e) => e.fromId === "symbol:svc.ts#C.go" && e.toId === "symbol:svc.ts#run" && e.kind === "calls"),
      "C.go → calls → run",
    );
    // no call edge to a name with no in-repo symbol
    assert.ok(!g.edges.some((e) => e.kind === "calls" && e.toId.includes("#return")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("output is deterministic across runs", async () => {
  const dir = repo({ "a.ts": "export function f(){}\nexport class C { m(){} }\n" });
  try {
    assert.deepEqual(await scanCode(dir), await scanCode(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("skips the same vendor/build dirs as the text walker (vendor, out, target, Pods)", async () => {
  const dir = repo({
    "real.ts": "export function real() {}\n",
    "vendor/lib.ts": "export function vendored() {}\n",
    "out/gen.ts": "export function generated() {}\n",
    "target/t.ts": "export function compiled() {}\n",
    "Pods/p.ts": "export function pod() {}\n",
    "DerivedData/d.ts": "export function derived() {}\n",
    "__pycache__/c.ts": "export function cached() {}\n",
  });
  try {
    const g = await scanCode(dir);
    const files = g.nodes.filter((n) => n.id.startsWith("file:")).map((n) => n.id);
    assert.deepEqual(files, ["file:real.ts"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every TS symbol carries the line it starts on", async () => {
  const dir = repo({
    "service.ts": "// header\nexport function helper() { return 1; }\n\nexport class Service {\n  run() {}\n}\nexport const arrow = () => 2;\n",
  });
  try {
    const g = await scanCode(dir);
    const line = (id: string) => g.nodes.find((n) => n.id === id)?.metadata?.line;
    assert.equal(line("symbol:service.ts#helper"), "L2");
    assert.equal(line("symbol:service.ts#Service"), "L4");
    assert.equal(line("symbol:service.ts#Service.run"), "L5");
    assert.equal(line("symbol:service.ts#arrow"), "L7");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("symbolic links to files and folders outside the repo are not followed", async (t) => {
  const dir = repo({ "real.ts": "export function realOne() {}\n" });
  const outsideFile = join(mkdtempSync(join(tmpdir(), "gk-out-")), "secret.ts");
  const outsideDir = mkdtempSync(join(tmpdir(), "gk-outd-"));
  try {
    writeFileSync(outsideFile, "export function marker_gk_leak_file() {}\n");
    writeFileSync(join(outsideDir, "inner.ts"), "export function marker_gk_leak_dir() {}\n");
    try {
      symlinkSync(outsideFile, join(dir, "linked.ts"), "file");
      symlinkSync(outsideDir, join(dir, "linkeddir"), "dir");
    } catch (err) {
      t.skip(`cannot create symbolic links here: ${(err as Error).message}`);
      return;
    }
    const json = JSON.stringify(await scanCode(dir));
    assert.ok(!json.includes("marker_gk_leak_file"), "linked file content must not be read");
    assert.ok(!json.includes("marker_gk_leak_dir"), "linked folder must not be descended");
    assert.ok(!json.includes(outsideFile), "outside file path must not appear");
    assert.ok(!json.includes(outsideDir), "outside folder path must not appear");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(outsideFile, ".."), { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("links that point back to the repo root do not loop", async (t) => {
  const dir = repo({ "a.ts": "export function fa() {}\n", "b.ts": "export function fb() {}\n" });
  try {
    try {
      symlinkSync(".", join(dir, "l1"), "dir");
      symlinkSync(".", join(dir, "l2"), "dir");
    } catch (err) {
      t.skip(`cannot create symbolic links here: ${(err as Error).message}`);
      return;
    }
    const g = await scanCode(dir);
    const count = (id: string) => g.nodes.filter((n) => n.id === id).length;
    assert.equal(count("file:a.ts"), 1);
    assert.equal(count("file:b.ts"), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an import written with a JavaScript ending resolves to the TypeScript source", async () => {
  const dir = repo({
    "a.ts": "import { b } from './b.js';\nimport { c } from './c.mjs';\nexport const x = b() + c();\n",
    "b.ts": "export function b() { return 1; }\n",
    "c.mts": "export function c() { return 2; }\n",
  });
  try {
    const g = await scanCode(dir);
    assert.ok(
      g.edges.some((e) => e.fromId === "file:a.ts" && e.toId === "file:b.ts" && e.kind === "imports"),
      "./b.js resolves to b.ts",
    );
    assert.ok(
      g.edges.some((e) => e.fromId === "file:a.ts" && e.toId === "file:c.mts" && e.kind === "imports"),
      "./c.mjs resolves to c.mts",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("when d.js and d.ts both exist, the import picks the TypeScript source d.ts", async () => {
  const dir = repo({
    "a.ts": "import { d } from './d.js';\nexport const y = d();\n",
    "d.ts": "export function d() { return 1; }\n",
    "d.js": "export function d() { return 2; }\n",
  });
  try {
    const g = await scanCode(dir);
    const importsOf = (to: string) =>
      g.edges.some((e) => e.fromId === "file:a.ts" && e.toId === to && e.kind === "imports");
    assert.equal(importsOf("file:d.ts"), true, "the TypeScript source is chosen");
    assert.equal(importsOf("file:d.js"), false, "the emitted d.js is not chosen");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an import through a symbolic link folder makes no edge to the linked file", async (t) => {
  const dir = repo({
    "src/main.ts": "import { x } from './link/o.js';\nimport { ok } from './ok';\nexport const y = x() + ok();\n",
    "src/ok.ts": "export function ok() { return 1; }\n",
  });
  const outsideDir = mkdtempSync(join(tmpdir(), "gk-link-"));
  try {
    writeFileSync(join(outsideDir, "o.ts"), "export function x() { return 2; }\n");
    try {
      symlinkSync(outsideDir, join(dir, "src", "link"), "dir");
    } catch (err) {
      t.skip(`cannot create symbolic links here: ${(err as Error).message}`);
      return;
    }
    const g = await scanCode(dir);
    const importsOf = (to: string) =>
      g.edges.some((e) => e.fromId === "file:src/main.ts" && e.toId === to && e.kind === "imports");
    assert.equal(importsOf("file:src/link/o.ts"), false, "a file reached only through a link is not an edge target");
    assert.equal(g.nodes.some((n) => n.id === "file:src/link/o.ts"), false);
    assert.equal(importsOf("file:src/ok.ts"), true, "an ordinary import in the same project still resolves");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});
