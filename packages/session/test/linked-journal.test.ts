import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkedWorktrees, verifiedProject, worktreeIdentity } from "@repo/workspace";
import { openJournal, readLinkedJournal } from "../src/index.ts";

test("expanded lessons can only use the verified linked worktree's private journal in this profile", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "linked-memory-")));
  try {
    const root = join(base, "shop");
    const child = join(base, "linked shop");
    const stateDir = join(base, "state");
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(
        [
          "git",
          "-c",
          "user.email=tests@example.com",
          "-c",
          "user.name=Harness",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: base, stdin: "ignore" },
      );
      if (!result.success) throw new Error(result.stderr.toString());
    };
    git("init", "-q", root);
    git("-C", root, "commit", "--allow-empty", "-qm", "start");
    git("-C", root, "worktree", "add", "-q", "--detach", child);
    const id = verifiedProject(root)?.id;
    if (!id) throw new Error("Expected a verified project.");
    expect(verifiedProject(child)?.id).toEqual(id);
    expect(linkedWorktrees(root, id)).toEqual([child]);
    expect(linkedWorktrees(child, id)).toEqual([root]);
    const copy = join(base, "copy");
    mkdirSync(copy);
    writeFileSync(join(copy, ".git"), readFileSync(join(child, ".git")));
    expect(verifiedProject(copy)).toBeNull();
    const scope = (path: string, profile: string) => ({
      kind: "project" as const,
      profile,
      account: null,
      worktreeId: worktreeIdentity({ root: path, cwd: path, kind: "git" }, profile),
    });
    const a = scope(root, "home");
    const b = scope(child, "home");
    using db = await openJournal({ root, stateDir, scope: a });
    expect(readLinkedJournal(db, a, b.worktreeId, () => true)).toBeNull();
    using peer = await openJournal({ root: child, stateDir, scope: b });
    peer.run("UPDATE learning_settings SET enabled=1");
    expect(
      readLinkedJournal(db, a, b.worktreeId, (source) =>
        source.query("SELECT enabled FROM learning_settings").get(),
      ),
    ).toEqual({ enabled: 1 });
    expect(() =>
      readLinkedJournal(db, a, b.worktreeId, (source) =>
        source.run("DELETE FROM learning_settings"),
      ),
    ).toThrow();
    expect(() =>
      readLinkedJournal(db, { ...a, profile: "work" }, b.worktreeId, () => true),
    ).toThrow();
    expect(readLinkedJournal(db, a, scope(child, "work").worktreeId, () => true)).toBeNull();
    git("-C", root, "worktree", "remove", child);
    expect(linkedWorktrees(root, id)).toEqual([]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
