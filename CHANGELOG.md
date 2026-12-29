# Changelog

All notable changes to GraphKit. The Swift package and the TypeScript package
(`typescript/`) share one canonical graph schema (`schema/SCHEMA.md`); the schema's
`schemaVersion` is versioned independently of the package tags.

**Tags.** Release tags are plain `X.Y.Z` (e.g. `1.7.0`); that is the canonical form. `vX.Y.Z`
is also accepted by `release.yml`, but prefer the plain form. The tag must equal
`typescript/package.json`'s version and have a `## [X.Y.Z]` section below.

## [Unreleased]

### Added
- **Swift and Kotlin have `calls` edges** (TypeScript, `code` scan). A method call is followed through what the value was
  declared as: properties, parameters, locals, return types, inheritance, extensions, companions and scope functions,
  then the module (Swift) or the package and imports (Kotlin). A name that leads nowhere, or to more than one symbol, has
  no edge; the edges are `INFERRED`. Measured against `swiftc` on 153 files of two real projects: no wrong edge, and 91
  to 99% of the real calls are found. Against the classes `kotlinc` makes of two public libraries: 98%
  of the edges are in the class files, the others are calls it renames or inlines, and 92% and 77% are found. Not
  followed: elements of a collection, generic values, `.init(…)`, and the receiver of a Kotlin builder block.

### Changed
- **A Swift or Kotlin method is `symbol:<file>#Type.method`** (TypeScript, `code` scan), as in TypeScript and Rust. It was
  `#method`, so two types of one file with a method of the same name shared one node. Nested types are `Outer.Inner`,
  and words inside comments and strings are no longer read as declarations.
- **A call or `extends` links to what the name refers to, not to every symbol with that name** (TypeScript, `code`
  scan). Names are followed the way the language does it: a local declaration first, then the file's imports (renamed,
  default, namespace, re-exported, `require`, `await import`), and methods through `this`, `super`, class fields, typed
  parameters and `new`. A name that leads nowhere in the scanned tree has no edge, so there are no `AMBIGUOUS` calls
  edges any more. Measured against the TypeScript type checker on 1,334 files of a real project: 14% of the calls edges
  were real before, all inspected ones are now, and 98% of the real calls are found (89% before). `new Foo()` and
  `<Foo/>` are calls. Python calls follow the file's imports in the same way; a method of an unknown object has no edge.
- **Files git ignores are not scanned** (TypeScript, `code` scan), so a staged copy of the source or generated output
  does not enter the graph twice. A repository inside the tree (a clone under an ignored `code/`, a submodule) answers
  for its own files, and a linked worktree inside the tree is left out. Without git every file is scanned, as before.
- **`index.md` is a short outline with a hard size budget** (TypeScript, `update`, `memory --index`,
  `index`): counts, then one line per document, skill or agent, and code file, at most 32,000 characters
  (`IndexOptions.maxChars`). Each cut section says how many entries it left out. The per-edge
  "Cross-references" list and the "Containers" heading are gone; every node and edge stays in the graph JSON,
  which the index mentions without a file name, because the caller chooses it.

### Fixed
- **A call inside a nested function no longer starts an edge from a node that does not exist** (TypeScript,
  `code` scan). Only top-level functions, top-level arrow consts and class methods get a node, but a call inside any
  named function, nested arrow or nested class method was attributed to that function's id, so the graph had
  `calls` edges with a dangling `fromId`. The call is now attributed to the nearest enclosing declaration that has
  a node, and a call with none is dropped, as top-level code always was.
- **A Python import of a file that cannot be read no longer points at a missing file node** (TypeScript, `code`
  scan). Such a file gets no node, but its import still resolved to it; the import now names a module, as an
  unresolved import does.
- **A long section is cut at the same character as in Swift** (TypeScript). The 4,000-character limit
  counted UTF-16 units, so a section with emoji was cut earlier than in the Swift generator, sometimes
  through the middle of an emoji.
- **A one-word heading mentioned in prose no longer links to every section with that heading**
  (TypeScript). "Overview" or "Security" produced thousands of `relatedTo`/`AMBIGUOUS` edges. As in the
  Swift generator, only titles of two or more words are matched, and each body is tested only against
  titles whose first word it contains, which also makes the pass much faster. Wiki-links, tags and
  containment edges are unchanged.

### Added
- **Rust** (TypeScript, `code` scan): files with `loc`, functions, types, traits and methods with their line, `use`
  paths as import edges (through modules, re-exports and the other crates of the tree; packages are `module:` nodes),
  `mod` as `contains`, `impl Trait for Type` as `implements`, and calls by path, `Self::` and `self.`. Tests are left out.
- **Import aliases** (TypeScript, `code` scan): `paths` and `baseUrl` of any `tsconfig*.json`, `imports` of a
  `package.json`, and the names of workspace packages lead to their files. `export … from` and `require` are import
  edges; a lazy `import()` is a `dependsOn` edge, so it does not close an import cycle.
- **File nodes carry their line count** (TypeScript CLI, `code` scan). Every file node from a code scan has
  `metadata.loc`, the number of lines as a decimal string, counted like `wc -l` (plus one for an unterminated
  last line; an empty file is `"0"`). A file that cannot be read keeps its node without `loc`. A refactoring
  loop can use it to find files that are too long without reading them. The Swift scanner's `loc` leaves out blank
  lines, so the two numbers differ for the same file.
- **Python imports reach files, and Python calls are edges** (TypeScript CLI, `code` scan). An import of a
  module in the scanned tree (`import utils`, `from pkg.mod import x`, `from .helpers import y`) now points at
  that file instead of a `module:<name>` node, so a Python import cycle is a cycle in the graph and an unused
  file has no incoming import. The standard library and packages stay module nodes. Calls inside a `def`
  become `calls` edges, matched by name among Python symbols only (unique → INFERRED, several → AMBIGUOUS),
  like the TypeScript call graph; calls in strings and comments are ignored. Line-based: a call inside a
  multi-line string can be misread, and `from . import m` points at the package's `__init__.py`.
- **OS view: Storage hub (10th) and agent runs.** Rust `rust/os-graph`: `storage` joins `HUB_KEYS`
  (one member per data group, sized by rows, status from the agent store health; a null report is
  the hub alone, off) and the Agents hub lists the newest runs that are not running now (status ring,
  newest labelled). Web: `OsHost` gains optional `storageClear`, `storageCompact`, `storageSettings`
  and `setStorageRetention`; `OsStorageError` carries the server's code. The Clear flow only confirms
  a shown dry run and re-previews once on a stale preview; Compact reports busy, disk_space and
  store_down; retention is 7 to 365 days. Controls are hidden when the host lacks the method.
  `typescript/src/system/types.ts` gains `storage`, `agents.recentRuns` and the clear and compact result types.
- **OS view package `web/` (`@dnsmalla/graph-kit-web`, private, consumed from source).** A
  React page behind an `OsHost` data interface: the whole OS as an interactive 3D graph (8 hubs —
  code, knowledge, memory, skills, models, agents, routines, kits) with drill-down into each part's
  own graph, the project's code as a point-cloud "brain", orbit/zoom/pan/pinch controls, focus,
  selection highlight, kind/cluster colours, search, a code-node drawer (code preview, open in the
  host's editor, depends-on / used-by) and a file Structure tree. Host contract additions:
  `openFile`, `loadFile`, `copyText`; open targets `explorer` and `codeGraph`.
- **Rust crate `rust/os-graph` (`graph-kit-os`)**, the canonical OS graph core, embedded in `web/`
  as WASM (`scripts/build-os-wasm.sh`, `--check --strict`): the system graph builder and orbit
  layout, `VizGraph` builders for the OS view and each part, a hub layout, and `SystemCoreNode`
  `path` / `kind`. Golden fixtures under `rust/os-graph/tests/golden/` are frozen and regenerated
  only by the `#[ignore]` writer tests.
- `typescript/src/system/types.ts`: optional `path` and `kind` on `SystemCoreNode`.
- **Committed single-file CLI bundle** at `bin/graph-kit.js` (esbuild, minified,
  dependencies included — the TypeScript compiler API accounts for most of its
  size). `graph-engine.json` points at it, so the repository is installable as a
  graph-engine plugin with **no install step**: a fresh clone with neither
  `node_modules/` nor `dist/` passes the manifest gate. Regenerate after any
  `typescript/src` change with `cd typescript && npm run bundle`.

### Changed
- **TypeScript code scan limit raised to 20,000 files, and truncation is reported.** The `code` scan
  used to stop silently at 2,000 files, so a 2,398-file repo lost ~400 files with no signal. The default is
  now 20,000. `scanCodeWithStats` returns `{ graph, stats: { files, limit, truncated } }` (`scanCode` is
  unchanged), and `graph-kit code` gains `--max-files <n>`. When the limit cuts the walk short, the CLI warns on
  stderr; the canonical graph document is unchanged. The summary line is still printed.
- **`graph-kit code --no-calls` leaves out `calls` edges.** They are most of a large graph (141k of 166k
  edges on the llm-ide tree, 42 MB total), and the Loop never reads them. Without the flag nothing changes;
  `scanCode`/`scanCodeWithStats` take `calls: false` for the same effect. The llm-ide Loop graph run passes it,
  bringing that graph to about 12 MB, under the desktop's 32 MB read limit.
- **CI covers the whole repository.** `ci.yml` also runs the Rust crate (`cargo test`, both clippy
  runs), the WASM glue reproducibility check (`build-os-wasm.sh --check --strict --glue-only`) and the web page
  (type-check and tests), and fails when `bin/graph-kit.js` is not a fresh build of `typescript/src`.
  The release workflow reuses that matrix before publishing.
- `scripts/build-os-wasm.sh` honours `OS_WASM_TOOLCHAIN` and remaps build paths, so the committed
  WASM no longer embeds the build machine's paths. `web/src/wasm/bytes.ts` was regenerated; the
  glue (`pkg/`) is unchanged.
- Release tags also accept `vX.Y.Z`; plain `X.Y.Z` is canonical.
- README has a "Using graph-kit from another project" section.

### Fixed
- **An import through a symbolic link draws no edge** (TypeScript CLI, `code` scan). The walker skips links, but an
  import written through a linked folder still drew an edge to a file outside the scanned folder that was not in the
  node list. An import edge is now kept only when its target is a collected file.
- **The scanners stay inside the folder they scan** (TypeScript CLI). A symbolic link is no longer followed in a code or
  doc scan, so a linked private file cannot end up in the memory text, and links back to a parent cannot make a scan
  endless. The skills scan still follows a linked skill folder, once, but never a linked file.
- **One Python line can no longer stall a scan**: a line with an open quote and many backslashes took exponential time.
- **`./a.js` resolves to `a.ts`** (also `.jsx`, `.mjs`, `.cjs`), as NodeNext projects write it; those imports had no edge.
- **TypeScript and JavaScript symbols had no line.** `tsScanner` wrote `metadata.line` only for the
  line-scanned languages (Swift, Kotlin, Python), so every function, class, method and interface from a
  `.ts`/`.js` file was indexed at line 0 by a consumer that reads it. Each symbol now carries the 1-based
  line its declaration starts on, as `L<n>` (the form the line and SCIP scanners write).
- **TypeScript code scanner skipped `.mjs`/`.cjs`.** `tsScanner`'s discovery set
  omitted both extensions while its `language()` mapping already claimed them,
  so any ESM-only tree scanned to **0 nodes**. Import resolution
  (`RESOLVE_EXTS`) had the same gap. Measured on a Node server tree:
  `0 → 65/26/194` nodes for three packages that previously produced nothing;
  TypeScript trees are unchanged.

### Removed
- **TypeScript OS graph core (`buildSystemGraph`, `orbitLayout`, `categorize`,
  `detectCommunities`, `fibonacciSphere`, `mulberry32`) removed from the Node package.**
  The canonical implementation is the Rust crate `rust/os-graph`, which the web page runs
  as embedded WASM. The TypeScript types (`SystemGraph`, `SystemCoreNode`, `OrbitLayout`,
  `OrbitOptions`, ...) remain exported from `system/types`. `SystemCoreNode.label` is now
  optional (the Rust core leaves out a missing title). Parity goldens are frozen fixtures.

**Breaking (Swift, GraphKit product).** Nine unreferenced public types — no
consumer in this repository called any of them, and none appears in the
`graph-engine.json` command contract. `GraphCore` is untouched.

- **Document → text pipeline**: `InputReader`, `PDFExtractor`, `EPUBExtractor`,
  `TextChunker`, `DocumentScanner`. GraphKit no longer extracts text from PDF or
  EPUB, and no longer depends on PDFKit/Vision.
- **Understand-Anything import**: `UAParser`, `UAStore`, `UAError`.
- **`CodeNoteWriter`**.

Text→graph (`MemoryGenerator`), code→graph (`StructureScanner`,
`StructureGraphBuilder`), the merge (`GraphMerger`) and the cache (`ScanCache`)
are unaffected.

## [1.7.0] - 2026-09-02

One repository, two products. The package now exports **GraphCore** (canonical
model + JSON contract + 2D/3D layout + memory-artifact rendering — everything a
consumer needs to *read and draw* a graph, always linked) alongside **GraphKit**
(the producers — everything that *creates* one, designed to be unpluggable or
supplied by a plugin). Layout, previously a consumer concern, is now part of the
package via GraphCore.

### Added
- **GraphCore product**: `CGData`/`CGNode`/`CGEdge` model, `GraphDocument` JSON
  contract, `MemoryChunk`/`GeneratedMemory`/`ScanResult`/`CodeScan` boundary
  DTOs, the deterministic cluster-aware layout engine (`GraphLayoutEngine`,
  Louvain communities, Barnes-Hut with ground-truth audits, quality metrics),
  `CGSimulation3D`, `MemoryArtifactRenderer` (graph-notes.md / doc-notes.md),
  `DocSetFingerprint`, `DocExtensions`, `EdgeWeight` (semantic edge weighting).
- **GraphMerger** (GraphKit): the code+doc join with doc→code cross-links —
  wikilinks (EXTRACTED), backtick mentions (INFERRED), and **declared
  `related-modules:` affinities (documents/EXTRACTED)**, which previously
  produced no edges at all. Fan-out capped per module, fan-in per file;
  authoring forms `./x`, `x/`, `x/*`, `x/**` normalised.
- **`MemoryGenerator.generate(roots:)`** multi-root walk.
- **Verification gates**: `graph-layout-lab` (layout vs exact N² ground truth,
  Louvain reference values, quality metrics) and `graph-engine-lab`
  (generation invariants) — plain executables so they run on toolchains
  without XCTest.
- TypeScript CLI: `memory` now emits `chunks` + `docCount` alongside the
  canonical document.

### Changed
- **Doc containment is `doc → chunk`, kind `contains`, EXTRACTED** in both
  implementations (was `chunk → doc` as `relatedTo`, which made a document's
  backbone indistinguishable from title-match noise; a real 13-doc folder
  shattered into 209 single-node components). Conformance fixture updated.
- Wikilink doc→code cross-links are `EXTRACTED` (author-asserted), no longer
  `INFERRED`.

### Removed
- `MemoryNotesWriter` — dead since the `.understand-anything/` layout was
  retired; every section it rendered was empty (it queried a node kind and
  metadata keys no producer emits). `MemoryArtifactRenderer` is the live
  replacement.


## [1.6.2] — 2026-08-30

### Changed
- **MemoryGenerator frontmatter parsing is now Yams-free.** A small line
  parser replaces `Yams.load`: agent skill/tool files often carry long
  single-line `description:` values with unquoted colons and nested
  `schema:` mappings, and `Yams.load` can trap (not throw) on non-scalar
  mapping keys — taking down the host process during background graph
  builds. The parser keeps the 1.6.1 metadata surface (`type`/`kind`,
  `tags` in all four spellings, `graph-only`, `related-modules`).
- The body returned after a frontmatter block is trimmed of the closing
  fence's trailing newline, so it always starts at its first content
  character (the two frontmatter tests that pinned this were red in the
  vendored fork this change reconciles; both are green here).
- **Yams is no longer a dependency of the Swift package.**

This reconciles the llm-ide vendored fork (`mac/LocalPackages/graph-kit`)
back upstream: both consumers now share one implementation.

## [1.6.1] — 2026-08-05

### Added
- **update --scip** (TypeScript, code): consume a Sourcegraph SCIP index for precise,
  compiler-derived code graphs (TS/JS, Python, Go, Java/Kotlin, Rust, …).
  New `typescript/src/code/scipScanner.ts`.

### Changed
- **BREAKING:** `scanCode` and `updateMemory` are now `async` (return `Promise`);
  callers must `await` them.

### Fixed
- `StructureScanner.fallbackList` and `FileStructureExtractor.fallbackEnumerate`
  (the non-git fallback file listers, used whenever a project has no `.git`) were
  each missing `graphify-out` and `system` from their skip-directory list — present
  only in `MemoryGenerator.excludedDocDirs`, a third near-identical copy. On a
  non-git project, this meant every re-scan re-discovered the indexer's own
  previous `system/graph/` output as new input and mirrored it one level deeper —
  unbounded self-referential nesting (confirmed in the field at 22 levels deep,
  644 files), which then floods every consumer of repo-memory context (e.g. the
  LLM-IDE Code Assistant's injected prompt) without bound. Consolidated all three
  copies into one shared `ExcludedDirs.names`.

## [1.6.0] — 2026-07-02

### Added
- **`DocCodeLinker`** (Swift, text): resolves backtick-quoted doc mentions (e.g.
  `` `kb/db.mjs` ``, `` `backupTo` ``) against a caller-supplied code-symbol
  inventory, producing scored doc→code link candidates. Replaces wikilink-only
  doc→code linking, which real-world docs essentially never use.
- **`graphOnly` / `relatedModules` on `MemoryChunk`** (Swift, text): populated from
  new `graph-only` / `related-modules` YAML frontmatter keys, letting a downstream
  consumer route a doc into the graph without also surfacing it as agent-facing
  memory, and declare which code modules a doc is about.

### Fixed
- **Re-export lines now captured as import edges** (Swift, scan):
  `FileStructureExtractor.importSpecifier` previously only recognized `import`,
  `require`, and dynamic `import()` — files using `export { X } from './m'`,
  `export * from './m'`, `export type { X } from './m'`, or a multi-line block's
  closing `} from './m';` had those dependency edges silently dropped, leaving
  re-export-heavy files with incomplete graphs.
- **Fence-aware markdown parsing** (Swift, text): headings, `#hashtags`, and
  `[[wikilinks]]` inside fenced code blocks (```` ``` ````/`~~~`) are no longer
  misread as real document content; the fallback title-match linker now ignores
  fenced content too. Chunk bodies still preserve fences for display.
- **Edge-noise reduction in doc-graph cross-chunk linking** (Swift, text): the
  title-match fallback now requires 2+ word tokens, so a single-word title like
  "Config" no longer whole-word-matches large swaths of a corpus; tags spread
  across more than 12 chunks are now skipped entirely as too generic to be a
  relatedness signal (previously truncated to an arbitrary clique of 6 regardless
  of how generic the tag was).

## [1.5.4] — 2026-06-29

### Fixed
- **Python imports now resolve against source roots** (Swift): `ImportResolver`
  matched dotted modules only relative to the repo root, so projects laid out
  under a source root on `sys.path` (e.g. `app/backend/`) had essentially every
  intra-repo Python import dropped — `from schema.user import X` looked for
  `schema/user.py` at the repo root instead of `app/backend/schema/user.py`.
  Resolution now walks the importing file's directory and every ancestor up to
  the repo root (deepest first, closest match wins), so source-root-relative and
  sibling imports both resolve while stdlib/third-party correctly stay unlinked.
  On a 2,049-file Python repo this took the code graph from 15 edges to 6,527.
  +4 tests.

## [1.5.3] — 2026-06-24

### Fixed
- **Generated-knowledge dirs excluded from the doc walker** (Swift): the text
  walker (`MemoryGenerator.collectDocs`) now skips `system`, `graphify-out`,
  `.code-notes`, `.understand-anything`, and the usual vendor/build dirs. It was
  indexing the indexer's *own* regenerated markdown (per-file code notes and
  duplicate `repo.md`/`index.md` summaries), which double-counted content and
  flooded the doc graph with duplicate nodes — e.g. a 175-doc project produced
  904 nodes / 19k edges, dropping to 32 real docs / 298 nodes once skipped.

## [1.5.1] — 2026-06-12

### Fixed
- **Vendor/build dirs excluded from the text walker** (TypeScript): node_modules,
  dist, .build and friends no longer leak into text graphs; one shared exclusion
  set now serves both the code and text walkers.

### Changed
- TypeScript `package.json` version re-synced with git tags (was stuck at 1.1.0).
- Added a root `LICENSE` file (MIT) matching the package metadata.

## [1.5.0] — 2026-06-05

### Added
- **Code → graph call edges** (TypeScript scanner): `scanCode` now emits `calls` edges
  (symbol → symbol) from function/method/arrow-const bodies, resolved by name — unique
  match → `INFERRED`, ambiguous → `AMBIGUOUS`, no in-repo match → dropped. Completes
  code-graph parity with the Swift scanner. +1 test (23 total).

## [1.4.0] — 2026-06-05

### Added
- **TypeScript code → graph scanner** (`scanCode`, `graph-kit code <dir>`, `update --code <dir>`):
  TS/JS via the TypeScript compiler API — file/symbol nodes (functions, classes, methods,
  interfaces, arrow-function consts) with `contains` / `imports` (resolved relative imports) /
  `inherits` / `implements` edges. Deterministic output. `mergeGraphs` unions a code graph
  into the memory index. (`typescript` promoted to a runtime dependency.)

## [1.3.0] — 2026-06-05 — multi-language platform

### Added
- **Canonical schema** (`schema/SCHEMA.md` + `schema/graph.schema.json`, `schemaVersion: 1`):
  the language-neutral node/edge contract every implementation conforms to, plus shared
  conformance fixtures under `schema/fixtures/`.
- **Swift**: `CGNode`/`CGEdge`/`CGData`/`CGNodeKind`/`CGEdgeKind`/`CGEdgeConfidence`/`UALayer`/
  `UATourStep` are now `Codable`; new `GraphDocument` envelope (`schemaVersion` + payload) with
  canonical (sorted-key) JSON encode/decode and a future-version guard. 4 new conformance tests
  (42 total).
- **TypeScript package** (`typescript/`, `@dnsmalla/graph-kit`): the canonical model + zod
  validation, a faithful port of the text→graph `MemoryGenerator`, a markdown index generator,
  and a `graph-kit` CLI (`memory` / `index` / `validate`). 11 tests incl. cross-language
  fixture conformance against `schema/fixtures/`.

### Fixed
- **Swift**: `MemoryNotesWriter.childSymbols` now accepts both `defines` and `contains`
  edges, so a code-scan graph (which emits `contains`) renders symbols instead of an empty
  index.
- README SwiftPM install URL corrected (`graph-kit.git`, was `GraphKit.git`).

### Added — memory engine (TypeScript)
- **Incremental, idempotent index generation** (`updateMemory` + `graph-kit update`): a
  content-hash manifest re-chunks only changed files and reuses cached chunks for the rest;
  a no-op run produces byte-identical output. Reports added/updated/unchanged/removed.
- **Background regeneration**: `graph-kit watch <dir>` (debounced) for live updates; `update`
  is hook-friendly (git post-commit / file watcher) for detached background runs.
- **Local-only artifacts**: writes `graph.json` + `index.md` + `cache.json` to a `.graphkit/`
  dir that **self-gitignores** (`*`) — generated memory never gets committed or pushed.
- **Skill + agent linking**: new canonical node kinds `skill` + `agent` (Swift + TS + JSON
  Schema); `scanSkills`/`scanAgents` turn `SKILL.md` + agent definitions into nodes, and
  `mergeCapabilities` links them to the docs/code that reference them. `update --skills <dir>
  --agents <dir>` folds them into the index so agents can consult memory at low token cost.

### Notes / next
- TypeScript **code → graph** scanner (TS/JS via the TypeScript compiler API) is the next
  milestone, then consuming the engine from auto-system (as a submodule) to generate its
  index — without moving its memory into GraphKit.

## [1.1.0] — 2026-06-03
- Added the document-extraction layer (`Extract/`: PDF + Vision OCR, EPUB, chunking). macOS 13+.
  Fixed two TextChunker bugs. 38 tests.

## [1.0.1] — 2026-06-03
- Fixed a force-unwrap in `CodeNoteWriter`.

## [1.0.0] — 2026-06-03
- Initial extraction of the shared code→graph + text→graph engine from InfiniteBrain + meet-notes.
