import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { scanCode } from "../src/code/tsScanner.js";
import { scanTyped } from "../src/code/typedScanner.js";

type Graph = Awaited<ReturnType<typeof scanCode>>;

async function scan(files: Record<string, string>, options?: Parameters<typeof scanCode>[1]): Promise<Graph> {
  const dir = mkdtempSync(join(tmpdir(), "gk-typed-"));
  try {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    return await scanCode(dir, options);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The calls as `file#From > file#To`, sorted. */
const calls = (g: Graph): string[] => g.edges.filter((e) => e.kind === "calls")
  .map((e) => `${e.fromId} > ${e.toId}`.replaceAll("symbol:", "")).sort();
const symbols = (g: Graph): string[] => g.nodes.filter((n) => n.id.startsWith("symbol:")).map((n) => n.id.split("#")[1]!).sort();

// ---- declarations ------------------------------------------------------------------------------------------------

test("swift declarations: types, nested types, methods under their type, no words from strings and comments", async () => {
  const g = await scan({ "a.swift": `
import Foundation
// class Ghost {}
/* func gone() { /* nested */ } */
let text = """
  func inText() {}
  """
public final class Shop: Base {
  struct Item { func price() -> Int { 1 } }
  enum Kind { case big, small }
  @discardableResult private func sell(_ item: Item) -> Bool { true }
  init() {}
}
protocol Drawable { func draw() }
extension Shop: Drawable { func draw() {} }
func free() {}
` });
  assert.deepEqual(symbols(g), ["Drawable", "Drawable.draw", "Shop", "Shop.Item", "Shop.Item.price", "Shop.Kind", "Shop.draw", "Shop.sell", "free"]);
  assert.ok(g.edges.some((e) => e.kind === "imports" && e.toId === "module:Foundation"));
  assert.equal(g.nodes.find((n) => n.id === "symbol:a.swift#free")?.metadata["line"], "L16");
});

test("kotlin declarations: objects, companions, extension functions, a constructor on its own line", async () => {
  const g = await scan({ "a.kt": `
package shop
import kotlin.text.Regex
class Store
@Inject internal constructor(private val db: Db) {
  fun open() {}
  companion object { fun create() = Store(Db()) }
}
class Db
object Tools { fun join() {} }
interface Handler { fun handle() }
fun String.shout(): String = this
fun free() {}
` });
  assert.deepEqual(symbols(g), ["Db", "Handler", "Handler.handle", "Store", "Store.create", "Store.open", "String.shout", "Tools", "Tools.join", "free"]);
  assert.ok(g.edges.some((e) => e.kind === "imports" && e.toId === "module:kotlin.text.Regex"));
});

// ---- swift calls -------------------------------------------------------------------------------------------------

test("swift: a method is found through what the value was declared as", async () => {
  const g = await scan({
    "Engine.swift": `
class Base { func log() {} }
class Engine: Base {
  static let shared = Engine()
  func start() -> Report { Report() }
  func stop() {}
}
struct Report { func show() {} }
struct Other { func start() {}  func stop() {} }
`,
    "Car.swift": `
class Car {
  private let engine: Engine
  var spare: Engine?
  init(engine: Engine) { self.engine = engine }
  func drive() {
    engine.start().show()
    spare?.stop()
    engine.log()
    if let spare { spare.stop() }
    let local = Engine()
    run { local.stop() }
    helper()
  }
  func helper() {}
  func other(_ x: Unknown) { x.start() }
}
func boot() { Engine.shared.stop() }
extension Engine { func again() { stop() } }
`,
  });
  assert.deepEqual(calls(g), [
    "Car.swift#Car.drive > Car.swift#Car.helper",
    "Car.swift#Car.drive > Engine.swift#Base.log",
    "Car.swift#Car.drive > Engine.swift#Engine",
    "Car.swift#Car.drive > Engine.swift#Engine.start",
    "Car.swift#Car.drive > Engine.swift#Engine.stop",
    "Car.swift#Car.drive > Engine.swift#Report.show",
    "Car.swift#Engine.again > Engine.swift#Engine.stop",
    "Car.swift#boot > Engine.swift#Engine.stop",
    "Engine.swift#Engine.start > Engine.swift#Report",
  ]);
  assert.ok(g.edges.filter((e) => e.kind === "calls").every((e) => e.confidence === "INFERRED"));
});

test("swift: a local name hides a function; a string's code counts, its text does not", async () => {
  const g = await scan({ "a.swift": `
func save() {}
func name() -> String { "" }
func hidden(save: () -> Void) { save() }
func hiddenLocal() { let save = { 1 }; _ = save() }
func shown() { print("save() \\(name())") }
func raw() { print(#"\\(name())"#) }
` });
  assert.deepEqual(calls(g), ["a.swift#shown > a.swift#name"]);
});

test("swift: argument labels choose; private stays in its file", async () => {
  const g = await scan({
    "a.swift": "struct A { func go(to: Int) {} }\nprivate func secret() {}\nfunc open() { secret() }\n",
    "b.swift": "func b(a: A) { a.go(to: 1); a.go(from: 1); secret() }\n",
  });
  assert.deepEqual(calls(g), ["a.swift#open > a.swift#secret", "b.swift#b > a.swift#A.go"]);
});

test("swift: a module of a package is seen only with its import", async () => {
  const g = await scan({
    "Package.swift": "",
    "Sources/Kit/k.swift": "public func ready() {}\n",
    "Sources/Yes/y.swift": "import Kit\nfunc y() { ready() }\n",
    "Sources/No/n.swift": "func n() { ready() }\n",
  });
  assert.deepEqual(calls(g), ["Sources/Yes/y.swift#y > Sources/Kit/k.swift#ready"]);
});

// ---- kotlin calls ------------------------------------------------------------------------------------------------

test("kotlin: values, scope functions, extension functions and templates", async () => {
  const g = await scan({ "a.kt": `
class Out { fun close() {} }
open class Base { fun log() {} }
class Engine(private var out: Out) : Base() {
  fun start(): Engine = this
  fun stop() { out.close(); log() }
}
fun Engine.restart() { stop(); start() }
fun main(e: Engine?, stop: () -> Unit) {
  e?.start()?.restart()
  e?.let { it.stop() }
  Engine(Out()).apply { restart() }
  stop()
  println("restart() \${label()} $e")
}
fun label() = "x"
` });
  assert.deepEqual(calls(g), [
    "a.kt#Engine.restart > a.kt#Engine.start",
    "a.kt#Engine.restart > a.kt#Engine.stop",
    "a.kt#Engine.stop > a.kt#Base.log",
    "a.kt#Engine.stop > a.kt#Out.close",
    "a.kt#main > a.kt#Engine",
    "a.kt#main > a.kt#Engine.restart",
    "a.kt#main > a.kt#Engine.start",
    "a.kt#main > a.kt#Engine.stop",
    "a.kt#main > a.kt#Out",
    "a.kt#main > a.kt#label",
  ]);
});

test("kotlin: a property hides the constructor parameter of the same name in methods", async () => {
  const g = await scan({ "a.kt": "class W { fun put() {} }\nclass C(out: Any) {\n  private val out = W()\n  fun go() { out.put() }\n}\n" });
  assert.ok(calls(g).includes("a.kt#C.go > a.kt#W.put"));
});

test("kotlin: packages, imports, renamed imports and members of an imported object", async () => {
  const g = await scan({
    "lib/a.kt": "package lib\nfun make() {}\nclass Box { companion object { fun of() {} } }\nobject Tools { fun check() {} }\n",
    "app/b.kt": "package app\nimport lib.make as build\nimport lib.Tools.check\nimport lib.Box\nfun b() { build(); check(); Box.of() }\n",
    "app/c.kt": "package app\nfun c() { make(); b() }\n",
  });
  assert.deepEqual(calls(g), [
    "app/b.kt#b > lib/a.kt#Box.of", "app/b.kt#b > lib/a.kt#Tools.check", "app/b.kt#b > lib/a.kt#make", "app/c.kt#c > app/b.kt#b",
  ]);
});

// ---- both --------------------------------------------------------------------------------------------------------

test("a name that could be two symbols gets no link, and languages do not mix", async () => {
  const g = await scan({
    "a.swift": "func twice() {}\n", "b.swift": "func twice() {}\n", "c.swift": "func c() { twice(); only() }\n", "d.kt": "fun only() {}\n",
  });
  assert.deepEqual(calls(g), []);
});

test("no calls edges when they are switched off, and no dangling edge", async () => {
  const files = { "a.swift": "func a() { b() }\nfunc b() {}\n" };
  assert.deepEqual(calls(await scan(files, { calls: false })), []);
  const g = await scan(files);
  const ids = new Set(g.nodes.map((n) => n.id));
  assert.equal(calls(g).length, 1);
  for (const e of g.edges) assert.ok(ids.has(e.fromId) && ids.has(e.toId), `dangling ${e.fromId} -> ${e.toId}`);
});

test("broken source ends, and fast", () => {
  const start = performance.now();
  for (const language of ["swift", "kotlin"] as const) {
    for (const text of ['let x = "', '"""', "/* /*", "class", "class A {", "func", "fun <", "}}}", ")(", "`", '"\\(', '"${', "import", "@", "a.", "enum class A { B(", "func f(", "x = [", "val (a"]) {
      scanTyped(text, language, "x");
    }
    for (const unit of ["(", "{", "<", "a.", "/*", "a<b,", "if ", "@a "]) scanTyped(`func f() { ${unit.repeat(3000)}`, language, "x");
  }
  assert.equal(scanTyped(`func f() {}\nfunc g() { ${"{".repeat(9000)}`, "swift", "x").funcs[0]?.name, "f");
  assert.ok(performance.now() - start < 5000);
});
