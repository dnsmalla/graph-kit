// Which files of a scan are the project's own, asked of git, so ignored output (a staged copy of the source, build
// results) does not enter the graph as a second copy of every name.

import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/** Tracked files plus untracked ones git does not ignore, relative to `dir`; null when git cannot say. */
function listFiles(dir: string): Set<string> | null {
  // A hook or a caller's repository must not redirect the question to another repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  // The scanned folder may be untrusted: its config must not start a program (core.fsmonitor can).
  const run = spawnSync("git", ["-c", "core.fsmonitor=false", "-C", dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { env, encoding: "utf8", timeout: 30_000, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  if (run.status !== 0 || !run.stdout) return null;
  return new Set(run.stdout.split("\0").filter(Boolean).map((p) => p.normalize("NFC")));
}

/** `repo`: a folder with a repository of its own (a clone, a submodule). `worktree`: a second checkout of another one. */
function repositoryKind(dir: string): "repo" | "worktree" | null {
  const marker = join(dir, ".git");
  try {
    if (lstatSync(marker).isDirectory()) return "repo";
    return /[\\/]worktrees[\\/]/.test(readFileSync(marker, "utf8")) ? "worktree" : "repo";
  } catch {
    return null;
  }
}

/**
 * Answers for one walk. A nested repository answers for its own files even when the outer one ignores its folder (a
 * project's `code/` holds clones); a linked worktree inside the tree is a second copy and is left out. Without git, or
 * when git lists nothing (the scanned folder itself is ignored), every file counts.
 */
export class OwnFiles {
  private repos: Array<{ dir: string; files: Set<string> | null }>;

  constructor(root: string) {
    this.repos = [{ dir: root, files: listFiles(root) }];
  }

  /** Called on entering a folder below the root; false = do not descend. */
  enter(dir: string): boolean {
    const kind = repositoryKind(dir);
    if (kind === "worktree") return false;
    if (kind === "repo") this.repos.push({ dir, files: listFiles(dir) });
    return true;
  }

  leave(dir: string): void {
    if (this.repos.length > 1 && this.repos[this.repos.length - 1]!.dir === dir) this.repos.pop();
  }

  has(file: string): boolean {
    const { dir, files } = this.repos[this.repos.length - 1]!;
    return files === null || files.has(relative(dir, file).split("\\").join("/").normalize("NFC"));
  }
}
