import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanCode } from "../src/code/tsScanner.js";

type Graph = Awaited<ReturnType<typeof scanCode>>;

async function scan(files: Record<string, string>, check: (g: Graph) => void, prepare: (dir: string) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "gk-bind-"));
  try {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    prepare(dir);
    const g = await scanCode(dir);
    const ids = new Set(g.nodes.map((n) => n.id));
    for (const e of g.edges) assert.ok(ids.has(e.fromId) && ids.has(e.toId), `dangling ${e.kind} ${e.fromId} -> ${e.toId}`);
    check(g);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const list = (g: Graph, kind: string) =>
  g.edges.filter((e) => e.kind === kind).map((e) => `${e.fromId.replace(/^\w+:/, "")} > ${e.toId.replace(/^\w+:/, "")}`).sort();

test("a call links to what the name refers to, not to every symbol with that name", async () => {
  await scan({
    "a.ts": "export function run() {}\n",
    "b.ts": "export function run() {}\n",
    "use.ts": "import { run } from './a';\nexport function go() { run(); }\n",
    "local.ts": "import { run } from './a';\nexport function param(run: () => void) { run(); }\nexport function inner() { const run = () => {}; run(); }\n",
    "unknown.ts": "export function other(job: any) { job.run(); globalThis.fetch(); fetch(); }\nexport function late() { run(); }\n",
    "fetch.ts": "export function fetch() {}\n",
  }, (g) => assert.deepEqual(list(g, "calls"), ["use.ts#go > a.ts#run"]));
});

test("renamed, default, namespace and re-exported imports are followed", async () => {
  await scan({
    "lib/a.ts": "export function one() {}\nexport default function main() {}\nfunction hidden() {}\nexport { hidden as shown };\n",
    "lib/index.ts": "export * from './a';\nexport { one as uno } from './a';\nexport * as ns from './a';\n",
    "use.ts": "import start, { one as first } from './lib/a';\nimport * as lib from './lib';\nimport { uno, shown, ns } from './lib';\n" +
      "export function f1() { first(); }\nexport function f2() { start(); }\nexport function f3() { lib.one(); }\n" +
      "export function f4() { uno(); }\nexport function f5() { shown(); }\nexport function f6() { ns.one(); }\n",
  }, (g) => {
    assert.deepEqual(list(g, "calls"), [
      "use.ts#f1 > lib/a.ts#one", "use.ts#f2 > lib/a.ts#main", "use.ts#f3 > lib/a.ts#one",
      "use.ts#f4 > lib/a.ts#one", "use.ts#f5 > lib/a.ts#hidden", "use.ts#f6 > lib/a.ts#one",
    ]);
    assert.ok(list(g, "imports").includes("lib/index.ts > lib/a.ts"), "a re-export is an import");
  });
});

test("methods are followed through this, super, fields, typed values and new", async () => {
  await scan({
    "store.ts": "export class Base { save() {} }\nexport class Store extends Base { load() { this.save(); } static open() {} }\n",
    "ui.tsx": "import { Store } from './store';\nexport interface Props { store: Store }\n" +
      "export function Panel({ store }: Props) { store.load(); return <Row/>; }\nfunction Row() { return <div/>; }\n" +
      "export function make() { const s = new Store(); s.save(); Store.open(); }\nexport function typed(s: Store | null) { s?.load(); }\n" +
      "export class App {\n  private store = new Store();\n  run() { this.store.load(); }\n}\n",
  }, (g) => assert.deepEqual(list(g, "calls"), [
    "store.ts#Store.load > store.ts#Base.save",
    "ui.tsx#App > store.ts#Store",
    "ui.tsx#App.run > store.ts#Store.load",
    "ui.tsx#Panel > store.ts#Store.load", "ui.tsx#Panel > ui.tsx#Row",
    "ui.tsx#make > store.ts#Base.save", "ui.tsx#make > store.ts#Store", "ui.tsx#make > store.ts#Store.open",
    "ui.tsx#typed > store.ts#Store.load",
  ]));
});

test("a lazy import is a dependency, not an import edge; its calls are still followed", async () => {
  await scan({
    "a.mjs": "import { b } from './b.mjs';\nexport function a() { b(); }\n",
    "b.mjs": "export async function b() { const { a } = await import('./a.mjs'); a(); const m = await import('./a.mjs'); m.a(); }\n",
    "c.cjs": "const { a } = require('./a.mjs');\nfunction c() { a(); }\n",
  }, (g) => {
    assert.deepEqual(list(g, "imports"), ["a.mjs > b.mjs", "c.cjs > a.mjs"]);
    assert.deepEqual(list(g, "dependsOn"), ["b.mjs > a.mjs"]);
    assert.deepEqual(list(g, "calls"), ["a.mjs#a > b.mjs#b", "b.mjs#b > a.mjs#a", "c.cjs#c > a.mjs#a"]);
  });
});

test("tsconfig paths, package imports and workspace packages lead to their files", async () => {
  await scan({
    "app/tsconfig.json": "{ \"files\": [], \"references\": [{ \"path\": \"./tsconfig.app.json\" }] }\n",
    "app/tsconfig.app.json": "{ // comments are allowed\n  \"compilerOptions\": { \"paths\": { \"@/*\": [\"./src/*\"] } } }\n",
    "app/package.json": "{ \"name\": \"app\", \"imports\": { \"#core/*\": { \"default\": \"./core/*.ts\" } } }\n",
    "app/src/util.ts": "export function util() {}\n",
    "app/core/deep.ts": "export function deep() {}\n",
    "kit/package.json": "{ \"name\": \"@me/kit\", \"main\": \"./dist/index.js\" }\n",
    "kit/src/index.ts": "export function kit() {}\n",
    "app/src/main.ts": "import { util } from '@/util';\nimport { deep } from '#core/deep';\nimport { kit } from '@me/kit';\nimport { gone } from 'left-pad';\n" +
      "export function main() { util(); deep(); kit(); gone(); }\n",
    "gone.ts": "export function gone() {}\n",
  }, (g) => assert.deepEqual(list(g, "calls"), [
    "app/src/main.ts#main > app/core/deep.ts#deep", "app/src/main.ts#main > app/src/util.ts#util", "app/src/main.ts#main > kit/src/index.ts#kit",
  ]));
});

test("python calls follow imports; a method of an unknown object is not guessed", async () => {
  await scan({
    "pkg/__init__.py": "from .money import tax\n",
    "pkg/money.py": "def tax(x):\n    return x\n\ndef get(x):\n    return x\n",
    "other.py": "def tax(x):\n    return 0\n",
    "main.py": "from pkg import (\n    tax as t,\n)\nfrom pkg import money\nimport other as o\n\ndef go(db):\n    t(1)\n    money.get(2)\n    o.tax(3)\n    db.get(4)\n    db.all().get(5)\n",
  }, (g) => {
    assert.deepEqual(list(g, "calls"), ["main.py#go > other.py#tax", "main.py#go > pkg/money.py#get", "main.py#go > pkg/money.py#tax"]);
    assert.ok(list(g, "imports").includes("main.py > pkg/money.py"));
  });
});

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], {
    cwd: dir, stdio: "ignore", env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
  });
const files = (g: Graph) => g.nodes.filter((n) => n.kind === "file").map((n) => n.id.slice(5)).sort();

test("ignored files stay out; a clone inside an ignored folder is scanned, a second worktree is not", async () => {
  await scan({
    ".gitignore": "gen/\ncode/\ntrees/\n",
    "main.ts": "export function m() {}\n",
    "new.ts": "export function untracked() {}\n",
    "gen/copy.ts": "export function m() {}\n",
    "code/clone/.gitignore": "tmp/\n",
    "code/clone/lib.ts": "export function lib() {}\n",
    "code/clone/tmp/x.ts": "export function x() {}\n",
  }, (g) => assert.deepEqual(files(g), ["code/clone/lib.ts", "main.ts", "new.ts"]), (dir) => {
    git(dir, "init");
    git(dir, "add", "main.ts");
    git(dir, "commit", "-m", "x");
    git(join(dir, "code/clone"), "init");
    git(dir, "worktree", "add", "trees/run", "-b", "run");
  });
});

test("a folder its own repository ignores is still scanned when it is the target", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gk-ign-"));
  try {
    git(dir, "init");
    writeFileSync(join(dir, ".gitignore"), "sub/\n");
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "b.ts"), "export function b() {}\n");
    assert.deepEqual(files(await scanCode(join(dir, "sub"))), ["b.ts"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
