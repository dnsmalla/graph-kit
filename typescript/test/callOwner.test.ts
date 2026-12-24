import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanCode } from "../src/code/tsScanner.js";

const SOURCE = `export function target(): number { return 1; }

export function outer(): number {
  function nested(): number { return target(); }
  const arrow = (): number => target();
  return nested() + arrow();
}

test("suite", () => {
  function helper(): number { return target(); }
  helper();
});
`;

test("a call inside a nested function belongs to the nearest declared owner, and every edge has both ends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gk-owner-"));
  try {
    writeFileSync(join(dir, "a.ts"), SOURCE);
    const code = await scanCode(dir);
    const ids = new Set(code.nodes.map((n) => n.id));
    for (const edge of code.edges) {
      assert.ok(ids.has(edge.fromId), `edge ${edge.kind} fromId has no node: ${edge.fromId}`);
      assert.ok(ids.has(edge.toId), `edge ${edge.kind} toId has no node: ${edge.toId}`);
    }
    const calls = code.edges.filter((e) => e.kind === "calls");
    // Two calls to target() in outer's nested function and arrow: both belong to outer.
    const fromOuter = calls.filter((e) => e.fromId === "symbol:a.ts#outer" && e.toId === "symbol:a.ts#target");
    assert.equal(fromOuter.length, 1, "the nested calls are attributed to outer, once per edge key");
    // helper is nested in a test callback, which has no node: its call has no owner and is dropped.
    assert.ok(!calls.some((e) => e.toId === "symbol:a.ts#target" && e.fromId !== "symbol:a.ts#outer"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an import of a Python file that cannot be read points at no file node", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root reads files whatever their mode");
  const dir = mkdtempSync(join(tmpdir(), "gk-owner-py-"));
  try {
    writeFileSync(join(dir, "main.py"), "import secret\ndef f():\n    return secret.g()\n");
    writeFileSync(join(dir, "secret.py"), "def g():\n    return 1\n");
    chmodSync(join(dir, "secret.py"), 0o000);
    const code = await scanCode(dir);
    const ids = new Set(code.nodes.map((n) => n.id));
    for (const edge of code.edges) {
      assert.ok(ids.has(edge.fromId) && ids.has(edge.toId), `dangling ${edge.kind} ${edge.fromId} -> ${edge.toId}`);
    }
  } finally {
    chmodSync(join(dir, "secret.py"), 0o600);
    rmSync(dir, { recursive: true, force: true });
  }
});
