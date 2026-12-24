import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countLines } from "../src/code/lineScanner.js";
import { scanCode } from "../src/code/tsScanner.js";

test("file nodes carry loc, the line count, as a string", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gk-loc-"));
  try {
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\nexport const b = 2;\n");
    writeFileSync(join(dir, "b.py"), "def f():\n    return 1\n");
    writeFileSync(join(dir, "c.ts"), "export const c = 3;\nexport const d = 4;");
    writeFileSync(join(dir, "empty.ts"), "");
    const code = await scanCode(dir);
    const loc = (source: string) =>
      code.nodes.find((n) => n.kind === "file" && n.metadata["source_file"] === source)?.metadata["loc"];
    assert.equal(loc("a.ts"), "2");
    assert.equal(loc("b.py"), "2");
    assert.equal(loc("c.ts"), "2", "an unterminated last line counts");
    assert.equal(loc("empty.ts"), "0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("countLines matches wc -l, plus one for an unterminated last line", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("x"), 1);
  assert.equal(countLines("x\n"), 1);
  assert.equal(countLines("x\ny"), 2);
  assert.equal(countLines("x\n\n"), 2);
});
