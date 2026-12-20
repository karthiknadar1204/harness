import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint } from "@repo/contracts/operations";
import { writeActiveState } from "../src/command-state.ts";
import {
  actions,
  claimAction,
  immediate,
  openJournal,
  prepareDeletion,
  readAction,
  readCommandState,
  settleAction,
  unresolvedAction,
} from "../src/index.ts";

test("a publication has one owner across restarts and must be reconciled before publishing or deleting", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-action-")));
  const root = join(home, "project");
  mkdirSync(root);
  try {
    const options = {
      root,
      stateDir: join(home, "state"),
      scope: {
        kind: "project",
        worktreeId: fingerprint(root),
        profile: "default",
        account: null,
      } as const,
    };
    using db = await openJournal(options);
    const ask = readCommandState(db);
    const publish = {
      id: crypto.randomUUID(),
      digest: fingerprint("push"),
      tool: "push",
      recovery: JSON.stringify({ ref: "refs/heads/topic" }),
    } as const;
    expect(claimAction(db, ask, publish, "approve")).toMatchObject({
      kind: "refused",
      decision: "denied",
    });
    const state = { ...ask, mode: "code" as const };
    immediate(db, () => writeActiveState(db, state));
    expect(claimAction(db, ask, publish, "approve")).toMatchObject({
      kind: "refused",
      decision: "changed",
    });
    expect(claimAction(db, state, publish, "deny").kind).toBe("refused");
    const claim = claimAction(db, state, publish, "approve");
    if (claim.kind !== "created") throw new Error("Expected dispatch");
    using reopened = await openJournal(options);
    expect(claimAction(reopened, state, publish, "approve").kind).toBe("replay");
    expect(() =>
      claimAction(reopened, state, { ...publish, digest: fingerprint("new") }, "approve"),
    ).toThrow("conflict");
    settleAction(db, claim.record, "uncertain");
    expect(() => settleAction(db, claim.record, "completed")).toThrow("changed");
    const pending = unresolvedAction(reopened, state.conversationId);
    if (!pending) throw new Error("Missing publication");
    expect(pending.status).toBe("uncertain");
    expect(() => prepareDeletion(reopened, state, state.conversationId)).toThrow("outstanding");
    const next = { ...publish, id: crypto.randomUUID() };
    expect(() => claimAction(reopened, state, next, "approve")).toThrow("/publish status");
    settleAction(reopened, pending, "completed");
    expect(actions(db, true)).toEqual([{ ...pending, status: "completed" }]);
    expect(unresolvedAction(db, null)).toBeNull();
    expect(claimAction(db, state, next, "approve").kind).toBe("created");
    db.run("UPDATE action_runs SET recovery='{}' WHERE id=?", [next.id]);
    expect(() => readAction(reopened, next.id)).toThrow("integrity");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
