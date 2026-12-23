// Render a CGData graph to a human + agent readable markdown index: a short
// outline — stats, then one line per document, capability and code file — that
// an agent can read in full. It has a hard size budget; the graph JSON holds the rest.

import { dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { CGData, CGNode, CGNodeKind } from "./models.js";
import { displayName } from "./text/memoryGenerator.js";

export interface IndexOptions {
  title?: string;
  maxItemsPerGroup?: number;
  /** Hard cap on the size of the index, in characters. */
  maxChars?: number;
}

const MAX_LINE_CHARS = 200;
// Edges that express "X owns/leads to child Y" for grouping.
const CHILD_EDGE_KINDS = new Set(["contains", "defines", "relatedTo"]);
// Each section may use this share of the room still left, so that a long list
// of documents cannot push the code files out entirely.
const SECTIONS: { heading: string; kinds: CGNodeKind[]; share: number }[] = [
  { heading: "Documents", kinds: ["memoryDoc"], share: 0.6 },
  { heading: "Skills and agents", kinds: ["skill", "agent"], share: 0.4 },
  { heading: "Code files", kinds: ["file", "module"], share: 1 },
];

export function generateIndex(graph: CGData, opts: IndexOptions = {}): string {
  const title = opts.title ?? "Graph Index";
  const maxItems = opts.maxItemsPerGroup ?? 8;
  const maxChars = opts.maxChars ?? 32_000;

  const nodesById = new Map(graph.nodes.map((n) => [n.id, n] as const));
  const children = childrenByParent(graph, nodesById);
  const root = commonDir(graph.nodes.filter((n) => n.kind === "memoryDoc").map(filePath));
  const label = (n: CGNode): string => {
    if (n.kind === "memoryDoc") {
      const p = filePath(n);
      return p ? relative(root, p) : n.title;
    }
    return n.metadata["path"] ?? n.title;
  };

  const out = [`# ${title}`, "", ...statsSection(graph), ""];
  out.push(
    "This is an outline. Every node and edge is in the graph JSON next to this file: " +
      "search it for a title or path, then follow `fromId`/`toId`.",
  );
  if (root) out.push(`Document paths are relative to \`${root}\`.`);
  let room = maxChars - out.join("\n").length;

  for (const { heading, kinds, share } of SECTIONS) {
    const entries = graph.nodes
      .filter((n) => kinds.includes(n.kind))
      .map((n) => ({ n, name: label(n) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (entries.length === 0) continue;
    const lines = ["", `## ${heading} (${entries.length})`, ""];
    // Reserve room for the heading and the "left out" line.
    let left = Math.floor(room * share) - lines.join("\n").length - 100;
    let shown = 0;
    for (const { n, name } of entries) {
      const kids = children.get(n.id) ?? [];
      const names = kids.slice(0, maxItems).map((k) => k.title).join("; ");
      const more = kids.length > maxItems ? `; +${kids.length - maxItems}` : "";
      let line = `- ${name}${kids.length ? `: ${names}${more}` : ""}`;
      if (line.length > MAX_LINE_CHARS) line = line.slice(0, MAX_LINE_CHARS - 1) + "…";
      if (line.length + 1 > left) break;
      left -= line.length + 1;
      lines.push(line);
      shown++;
    }
    if (shown < entries.length) {
      lines.push(`- _${entries.length - shown} of ${entries.length} left out; search the graph JSON._`);
    }
    room -= lines.join("\n").length + 1;
    out.push(...lines);
  }

  // The header alone can exceed a very small budget.
  return (out.join("\n").trimEnd() + "\n").slice(0, maxChars);
}

function filePath(n: CGNode): string {
  const url = n.metadata["fileURL"];
  return url?.startsWith("file:") ? fileURLToPath(url) : "";
}

function commonDir(paths: string[]): string {
  const dirs = paths.filter((p) => p !== "").map((p) => dirname(p).split(sep));
  if (dirs.length === 0) return "";
  let common = dirs[0]!;
  for (const d of dirs) {
    let i = 0;
    while (i < common.length && common[i] === d[i]) i++;
    common = common.slice(0, i);
  }
  return common.join(sep) || sep;
}

function statsSection(graph: CGData): string[] {
  const byKind = new Map<CGNodeKind, number>();
  for (const n of graph.nodes) byKind.set(n.kind, (byKind.get(n.kind) ?? 0) + 1);
  const lines = [`- **Nodes:** ${graph.nodes.length}`, `- **Edges:** ${graph.edges.length}`];
  const kinds = [...byKind.entries()].sort((a, b) => b[1] - a[1]);
  if (kinds.length > 0) {
    lines.push(
      "- **By kind:** " + kinds.map(([k, n]) => `${displayName(k)}×${n}`).join(", "),
    );
  }
  const edgeKinds = new Map<string, number>();
  for (const e of graph.edges) edgeKinds.set(e.kind, (edgeKinds.get(e.kind) ?? 0) + 1);
  if (edgeKinds.size > 0) {
    lines.push("- **Edges by kind:** " + [...edgeKinds].map(([k, n]) => `${k}×${n}`).join(", "));
  }
  return lines;
}

/** One pass over the edges: parent id → children, in graph (document) order. */
function childrenByParent(graph: CGData, nodesById: Map<string, CGNode>): Map<string, CGNode[]> {
  const ids = new Map<string, Set<string>>();
  const add = (parent: string, child: string) => {
    if (parent !== child) (ids.get(parent) ?? ids.set(parent, new Set()).get(parent)!).add(child);
  };
  for (const e of graph.edges) {
    // Outgoing ownership: code graphs emit file/module -contains/defines-> symbol.
    if (CHILD_EDGE_KINDS.has(e.kind)) add(e.fromId, e.toId);
    // Inversion for older memory graphs: chunk -relatedTo-> memoryDoc.
    if (e.kind === "relatedTo" && nodesById.get(e.toId)?.kind === "memoryDoc") add(e.toId, e.fromId);
  }
  return new Map(
    [...ids].map(([parent, set]) => [
      parent,
      [...set].flatMap((id) => nodesById.get(id) ?? []),
    ]),
  );
}
