import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import { commitCommand, openJournal, readCommandState, recordDecision } from "../src/index.ts";

test("decisions survive restarts, reject stale sessions and never grant a second dispatch", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "decision-")));
  const root = join(home, "repo");
  mkdirSync(root);
  try {
    const settings = {
      root,
      stateDir: join(home, "state"),
      scope: {
        kind: "project",
        profile: "work",
        worktreeId: "f".repeat(64),
        account: null,
      } as const,
    };
    using db = await openJournal(settings);
    const previous = readCommandState(db);
    const edit = {
      id: crypto.randomUUID(),
      state: previous,
      tool: "edit",
      digest: fingerprint("proposed edit"),
      decision: "approved",
    } as const;
    expect(recordDecision(db, () => edit)).toBe("denied");
    const key = operationKeySchema.parse("mode");
    commitCommand(db, {
      key,
      input: "/mode code",
      execute: (state) => ({
        state: { ...state, mode: "code" },
        events: [
          { version: 1, requestId: key, sequence: 1, type: "started", command: "mode" },
          { version: 1, requestId: key, sequence: 2, type: "message", text: "Code" },
          {
            version: 1,
            requestId: key,
            sequence: 3,
            type: "finished",
            outcome: "success",
            exitCode: 0,
          },
        ],
      }),
    });
    const state = readCommandState(db);
    const decision = {
      id: crypto.randomUUID(),
      state,
      tool: "create",
      digest: fingerprint("never save raw input"),
      decision: "approved",
    } as const;
    expect(recordDecision(db, () => decision)).toBe("approved");
    using second = await openJournal(settings);
    expect(recordDecision(second, () => decision)).toBe("duplicate");
    expect(
      recordDecision(second, () => ({ ...decision, id: crypto.randomUUID(), state: previous })),
    ).toBe("changed");
    expect(
      recordDecision(second, () => ({ ...decision, id: crypto.randomUUID(), decision: "denied" })),
    ).toBe("denied");
    expect(recordDecision(db, () => edit)).toBe("changed");
    expect(recordDecision(db, () => ({ ...edit, state, decision: "allowed" }))).toBe("denied");
    expect(recordDecision(db, () => ({ ...edit, state }))).toBe("approved");
    expect(recordDecision(second, () => ({ ...edit, state }))).toBe("duplicate");
    const rows = db.query("SELECT * FROM tool_decisions ORDER BY id").all();
    expect(rows).toHaveLength(9);
    expect(JSON.stringify(rows)).not.toContain("never save raw input");
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
});
