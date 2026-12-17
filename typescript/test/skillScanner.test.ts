import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanSkills, scanAgents, mergeCapabilities } from "../src/skills/skillScanner.js";
import { generateFromDir } from "../src/text/memoryGenerator.js";

test("scanSkills reads SKILL.md frontmatter into skill nodes", () => {
  const root = mkdtempSync(join(tmpdir(), "gk-sk-"));
  try {
    mkdirSync(join(root, "configure-auth"), { recursive: true });
    writeFileSync(
      join(root, "configure-auth", "SKILL.md"),
      "---\nname: configure-auth\ndescription: Set up authentication\n---\n# Configure Auth\n",
    );
    const skills = scanSkills(root);
    assert.equal(skills.length, 1);
    assert.equal(skills[0]!.id, "skill:configure-auth");
    assert.equal(skills[0]!.kind, "skill");
    assert.equal(skills[0]!.metadata["description"], "Set up authentication");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scanAgents reads agent .md files into agent nodes", () => {
  const root = mkdtempSync(join(tmpdir(), "gk-ag-"));
  try {
    writeFileSync(join(root, "planner.md"), "---\nname: planner\ndescription: Plans work\n---\nbody\n");
    const agents = scanAgents(root);
    assert.equal(agents.length, 1);
    assert.equal(agents[0]!.id, "agent:planner");
    assert.equal(agents[0]!.kind, "agent");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the skill walk follows a linked skill folder once, never a linked file or a link back to a parent", (t) => {
  const root = mkdtempSync(join(tmpdir(), "gk-sk-link-"));
  const outside = mkdtempSync(join(tmpdir(), "gk-sk-out-"));
  try {
    mkdirSync(join(root, "real"), { recursive: true });
    writeFileSync(join(root, "real", "SKILL.md"), "---\nname: real\n---\nx\n");
    writeFileSync(join(outside, "private.md"), "---\nname: marker_gk_leak_file\n---\nx\n");
    mkdirSync(join(outside, "kit"));
    writeFileSync(join(outside, "kit", "SKILL.md"), "---\nname: installed\n---\nx\n");
    try {
      mkdirSync(join(root, "leaked"));
      symlinkSync(join(outside, "private.md"), join(root, "leaked", "SKILL.md"), "file");
      symlinkSync(join(outside, "kit"), join(root, "installed"), "dir");
      symlinkSync(root, join(root, "loop1"), "dir");
      symlinkSync(root, join(root, "loop2"), "dir");
    } catch (err) {
      t.skip(`cannot create symbolic links here: ${(err as Error).message}`);
      return;
    }
    const skills = scanSkills(root);
    assert.deepEqual(skills.map((s) => s.id).sort(), ["skill:installed", "skill:real"], "installed skills are links to their folders");
    assert.ok(!JSON.stringify(skills).includes("marker_gk_leak_file"), "a linked SKILL.md can be any file, so it is not read");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("mergeCapabilities links a skill to a memory doc that mentions it", () => {
  const vault = mkdtempSync(join(tmpdir(), "gk-cap-"));
  const skillsRoot = mkdtempSync(join(tmpdir(), "gk-caps-"));
  try {
    // mergeCapabilities matches on node titles/headings (bodies aren't in the
    // assembled graph), so the skill name appears as a heading here.
    writeFileSync(join(vault, "auth.md"), "# Auth design\nintro\n\n## configure-auth\nsetup details\n");
    mkdirSync(join(skillsRoot, "configure-auth"), { recursive: true });
    writeFileSync(join(skillsRoot, "configure-auth", "SKILL.md"), "---\nname: configure-auth\n---\nx\n");

    const { graph } = generateFromDir(vault);
    const merged = mergeCapabilities(graph, scanSkills(skillsRoot));

    const skill = merged.nodes.find((n) => n.id === "skill:configure-auth");
    assert.ok(skill, "skill node added");
    assert.ok(
      merged.edges.some((e) => e.fromId === "skill:configure-auth" && e.kind === "relatedTo"),
      "skill linked to the doc that mentions it",
    );
  } finally {
    rmSync(vault, { recursive: true, force: true });
    rmSync(skillsRoot, { recursive: true, force: true });
  }
});
