import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint } from "@repo/contracts/operations";
import { decide, propose } from "@repo/memory";
import { openJournal, readCommandState } from "@repo/session";
import { verifiedProject, workspaceIdentity, worktreeIdentity } from "@repo/workspace";
import { recall } from "../src/recall.ts";

const source = "export const price=(n:number)=>n/100;";
const cases = { deposit: 450, refund: -100, coupon: 0, postage: 99 };
const suite = [
  'import {expect,test} from "bun:test";',
  'import {price} from "./price";',
  ...Object.entries(cases).map(
    ([name, amount]) => `test("${name}",()=>expect(price(${amount})).toBe(${amount / 100}));`,
  ),
].join("\n");

function checkout(root: string) {
  return {
    workspace: { root, identity: workspaceIdentity(root), protectedRoots: [] },
    scope: {
      kind: "project" as const,
      profile: "default",
      account: null,
      worktreeId: worktreeIdentity({ root, cwd: root, kind: "git" }, "default"),
    },
  };
}

function draft(db: Database, name: string) {
  const path = "price.test.ts";
  const row = propose(db, {
    conversationId: readCommandState(db).conversationId,
    jobId: crypto.randomUUID(),
    topic: fingerprint({ files: ["price.ts"], check: path, name }),
    text: `Convert ${name} cents to dollars.`,
    evidence: {
      constraint: null,
      correction: null,
      files: [{ path: "price.ts", hash: fingerprint(source), before: "n/10", after: "n/100" }],
      checks: [{ path, hash: fingerprint(suite), name }],
    },
  });
  if (!row) throw new Error("Expected a pending lesson.");
  return row;
}

test("local suppression excludes an expanded topic before ranking linked lessons", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "recall-")));
  try {
    const root = join(base, "origin");
    const other = join(base, "worktree");
    const stateDir = join(base, "state");
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(
        ["git", "-c", "user.email=tests@example.com", "-c", "user.name=Harness", ...args],
        { cwd: base, stdin: "ignore" },
      );
      if (!result.success) throw new Error(result.stderr.toString());
    };
    git("init", "-q", root);
    writeFileSync(join(root, "price.ts"), source);
    writeFileSync(join(root, "price.test.ts"), suite);
    git("-C", root, "add", ".");
    git("-C", root, "commit", "--no-gpg-sign", "-qm", "prices");
    git("-C", root, "worktree", "add", "-q", "--detach", other);
    const projectId = verifiedProject(root)?.id;
    if (!projectId) throw new Error("Expected a verified Git project.");
    const origin = checkout(root);
    const local = checkout(other);
    using db = await openJournal({ root, stateDir, scope: origin.scope });
    using peer = await openJournal({ root: other, stateDir, scope: local.scope });
    for (const name of Object.keys(cases)) {
      const { id } = draft(db, name);
      decide(db, origin.workspace, id, {
        kind: "approve",
        expectedStatus: "pending",
        expectedRevision: 1,
      });
      decide(db, origin.workspace, id, {
        kind: "expand",
        projectId,
        expectedStatus: "approved",
        expectedRevision: 1,
      });
    }
    const query = "Check the deposit cents.";
    const linked = () => recall(peer, local.workspace, local.scope, query);
    expect(linked()[0]?.text).toContain("deposit");
    const pending = draft(peer, "deposit");
    decide(peer, local.workspace, pending.id, {
      kind: "suppress",
      expectedStatus: "pending",
      expectedRevision: 1,
    });
    const visible = linked();
    expect(visible).toHaveLength(3);
    expect(visible.some((lesson) => lesson.text.includes("deposit"))).toBe(false);
    expect(recall(db, origin.workspace, origin.scope, query)[0]?.text).toContain("deposit");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
