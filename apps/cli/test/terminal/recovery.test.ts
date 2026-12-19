import { expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openJournal, readCommandState, readEdit, saveEdit } from "@repo/session";
import { preparePatch } from "@repo/tools";
import { discoverWorkspace, registerWorkspace, workspaceIdentity } from "@repo/workspace";
import { exit, terminalFixture } from "./pty.ts";

type Journal = Parameters<typeof openJournal>[0];

async function interruptPatch(journal: Journal) {
  const { root, stateDir } = journal;
  const identity = workspaceIdentity(root);
  const id = crypto.randomUUID();
  const edits = [
    { path: "first.txt", before: "first", after: "first change" },
    { path: "second.txt", before: "second", after: "second change" },
  ];
  const files = preparePatch({ root, identity, protectedRoots: [stateDir] }, edits, null);
  using db = await openJournal(journal);
  const state = readCommandState(db);
  const action = {
    id,
    files,
    workspace: identity,
    conversationId: state.conversationId,
    undoOf: null,
  };
  saveEdit(db, state, action);
  const script = `
    import { commitEditFile, openJournal, readCommandState, readEdit } from "@repo/session";
    import { lockWorkspace, replaceWorkspaceFile } from "@repo/workspace";
    const journal = JSON.parse(process.env.TEST_JOURNAL);
    using db = await openJournal(journal);
    const state = readCommandState(db);
    const { action } = readEdit(db, state.conversationId, null, "pending");
    const [file] = action.files;
    using lock = lockWorkspace(journal.root, action.workspace);
    commitEditFile(db, state, action, file.path, () => {
      replaceWorkspaceFile(journal.root, file.path, file.version, file.after, file.mode);
      process.kill(process.pid, "SIGKILL");
    });
  `;
  const child = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: join(import.meta.dir, "../.."),
    env: { PATH: process.env.PATH, TEST_JOURNAL: JSON.stringify(journal) },
    timeout: 5000,
  });
  expect(child.stderr.toString()).toBe("");
  expect(child.signalCode).toBe("SIGKILL");
  expect(readEdit(db, state.conversationId, id, "pending")?.completed).toEqual([]);
  return id;
}

async function interruptedCheckout(t: ReturnType<typeof terminalFixture>) {
  const first = join(t.repo, "first.txt");
  const second = join(t.repo, "second.txt");
  writeFileSync(first, "first\n");
  writeFileSync(second, "second\n");
  const exec = (input: string) => t.launch(t.repo, ["exec", "--trust-root", t.repo, input], null);
  expect(exec("/mode code").code).toBe(0);
  const workspace = await discoverWorkspace(t.repo);
  const { root, profile, worktreeId } = await registerWorkspace({
    workspace,
    stateDir: t.state,
    profile: "default",
  });
  const id = await interruptPatch({
    root,
    stateDir: t.state,
    scope: { kind: "project", profile, worktreeId, account: null },
  });
  expect(readFileSync(first, "utf8")).toBe("first change\n");
  expect(readFileSync(second, "utf8")).toBe("second\n");
  return { first, second, id, exec };
}

test("a CLI restart reconciles a file written before SIGKILL and reviews the remaining edit", async () => {
  using t = terminalFixture();
  const { first, second, id, exec } = await interruptedCheckout(t);
  const inode = statSync(first).ino;
  const diff = exec("/diff");
  expect(diff.code).toBe(0);
  expect(diff.text).toContain(`/resume ${id}`);
  expect(diff.text).toContain("second.txt");
  const blocked = exec("/new");
  expect(blocked.code).toBe(1);
  expect(blocked.text).toContain("Unfinished edit");
  const denied = t.interactive(
    t.repo,
    [],
    [
      { send: `/resume ${id}\r` },
      { expect: "Already written" },
      { expect: "+second change" },
      { expect: "Approve once" },
      { send: "n" },
      { expect: "Denied" },
      ...exit,
    ],
  );
  expect(denied.code).toBe(0);
  expect(readFileSync(second, "utf8")).toBe("second\n");
  const resumed = t.interactive(
    t.repo,
    [],
    [
      { send: "/resume\r" },
      { expect: "Approve once" },
      { send: "y" },
      { expect: "Applied" },
      { send: "/resume\r" },
      { expect: "No pending edits" },
      ...exit,
    ],
  );
  expect(resumed.code).toBe(0);
  expect(statSync(first).ino).toBe(inode);
  expect(readFileSync(first, "utf8")).toBe("first change\n");
  expect(readFileSync(second, "utf8")).toBe("second change\n");
  expect(exec("/new").code).toBe(0);
}, 10000);

test("keeping a conflicted checkout requires approval and leaves both files untouched", async () => {
  using t = terminalFixture();
  const { first, second, exec } = await interruptedCheckout(t);
  writeFileSync(first, "developer revision\n");
  const inodes = () => [statSync(first).ino, statSync(second).ino];
  const before = inodes();
  const review = [
    { send: "/resume --keep\r" },
    { expect: "Review action" },
    { expect: "Approve once" },
  ];
  const denied = t.interactive(
    t.repo,
    [],
    [
      { send: "/resume\r" },
      { expect: "Conflict" },
      ...review,
      { send: "n" },
      { expect: "Denied" },
      ...exit,
    ],
  );
  expect(denied.code).toBe(0);
  expect(exec("/new").text).toContain("Unfinished edit");
  const kept = t.interactive(
    t.repo,
    [],
    [
      ...review,
      { send: "y" },
      { expect: "Kept current files" },
      { send: "/resume\r" },
      { expect: "No pending edits" },
      ...exit,
    ],
  );
  expect(kept.code).toBe(0);
  expect(inodes()).toEqual(before);
  expect(readFileSync(first, "utf8")).toBe("developer revision\n");
  expect(readFileSync(second, "utf8")).toBe("second\n");
  expect(exec("/new").code).toBe(0);
}, 10000);
