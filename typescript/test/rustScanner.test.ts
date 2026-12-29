import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { rustCode, scanRust, useLeaves } from "../src/code/rustScanner.js";
import { scanCode } from "../src/code/tsScanner.js";

test("comments, strings, raw strings and characters are blanked; lifetimes and lines are kept", () => {
  const source = "fn a<'a>(x: &'a str) { b(\"c(\\\" }\"); /* d( /* e( */ */ r#\"f(\"}\"#; '{'; '\\''; b'}'; } // g(\nfn h() {}\n";
  const code = rustCode(source);
  assert.equal(code.length, source.length);
  assert.equal(code.split("\n").length, source.split("\n").length);
  assert.match(code, /fn a<'a>\(x: &'a str\) \{ b\(/);
  assert.doesNotMatch(code, /[cdefg]\(/);
  assert.equal(code.split("{").length, code.split("}").length, "only real braces are left");
});

test("use trees become one path per name", () => {
  assert.deepEqual(useLeaves("crate::a::{self, b as c, d::{E, f}, g::*}"), [
    { local: "a", path: ["crate", "a"] }, { local: "c", path: ["crate", "a", "b"] },
    { local: "E", path: ["crate", "a", "d", "E"] }, { local: "f", path: ["crate", "a", "d", "f"] },
    { local: "*", path: ["crate", "a", "g"] },
  ]);
});

test("symbols know their impl; tests, nested functions and signatures do not mislead", () => {
  const f = scanRust(`
pub struct Store<T> { x: [u8; 4], t: T }
impl<T: Fn(u8) -> u8> Store<T> {
    pub fn new(a: [u8; 2], f: impl Fn(u8)) -> impl Iterator<Item = u8> { Self::load(); helper::<u8>(1) }
    fn load(&self) { self.save(); self.t.save(); other.save(); println!("{}", outer()); }
}
impl std::fmt::Display for Store<u8> { fn fmt(&self) {} }
trait Saver { fn save(&self); fn twice(&self) { self.save() } }
fn outer() { fn inner() { helper(2) } inner() }
#[cfg(test)]
mod tests { use super::*; #[test] fn works() { outer() } }
#[tokio::test]
async fn also_a_test() { outer() }
`);
  assert.deepEqual(f.symbols.map((s) => `${s.kind} ${s.name} L${s.line}`), [
    "struct Store L2", "method Store.new L4", "method Store.load L5", "method Store.fmt L7",
    "trait Saver L8", "method Saver.save L8", "method Saver.twice L8", "function outer L9",
  ]);
  assert.deepEqual(f.impls, [{ type: "Store", trait: ["std", "fmt", "Display"] }]);
  assert.deepEqual(f.calls.map((c) => `${c.from} > ${c.path.join("::")}`), [
    "Store.new > Store::load", "Store.new > helper", "Store.load > Store::save", "Store.load > outer",
    "Saver.twice > Saver::save", "outer > helper", "outer > inner",
  ]);
  assert.deepEqual(f.uses, [], "a test module's imports are not the file's");
});

test("modules, use paths, re-exports and other crates of the tree are followed; packages are module nodes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gk-rust-"));
  try {
    for (const [name, body] of Object.entries({
      "core/Cargo.toml": "[package]\nname = \"my-core\"\n",
      "core/src/lib.rs": "mod util;\npub mod store;\npub use util::help;\npub fn top() { util::help() }\n",
      "core/src/util.rs": "use super::top;\npub fn help() { top() }\npub fn run() {}\n",
      "core/src/store/mod.rs": "mod disk;\nuse crate::util;\npub struct Store;\nimpl Store { pub fn open() { util::run(); disk::write() } }\n",
      "core/src/store/disk.rs": "use serde::Serialize;\npub fn write() { super::super::util::run() }\n",
      "app/Cargo.toml": "[package]\nname = \"app\"\n",
      "app/src/main.rs": "use my_core::store::Store;\nuse my_core::help;\nfn main() { Store::open(); help(); run(); x.run(); }\n",
    })) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    const g = await scanCode(dir);
    const list = (kind: string) => g.edges.filter((e) => e.kind === kind && !e.toId.startsWith("module:"))
      .map((e) => `${e.fromId.replace(/^\w+:/, "")} > ${e.toId.replace(/^\w+:/, "")}`).sort();
    assert.deepEqual(list("calls"), [
      "app/src/main.rs#main > core/src/store/mod.rs#Store.open", "app/src/main.rs#main > core/src/util.rs#help",
      "core/src/lib.rs#top > core/src/util.rs#help",
      "core/src/store/disk.rs#write > core/src/util.rs#run",
      "core/src/store/mod.rs#Store.open > core/src/store/disk.rs#write", "core/src/store/mod.rs#Store.open > core/src/util.rs#run",
      "core/src/util.rs#help > core/src/lib.rs#top",
    ]);
    // lib.rs and util.rs use each other, which is ordinary for a module and its parent: no import cycle.
    assert.deepEqual(list("imports"), [
      "app/src/main.rs > core/src/store/mod.rs", "app/src/main.rs > core/src/util.rs",
      "core/src/store/mod.rs > core/src/util.rs", "core/src/util.rs > core/src/lib.rs",
    ]);
    assert.ok(list("contains").includes("core/src/lib.rs > core/src/util.rs"));
    assert.ok(g.edges.some((e) => e.fromId === "file:core/src/store/disk.rs" && e.toId === "module:serde"));
    assert.equal(g.nodes.find((n) => n.id === "symbol:core/src/store/mod.rs#Store")?.metadata.line, "L3");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
