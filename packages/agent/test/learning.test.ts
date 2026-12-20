import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import { decide, propose } from "@repo/memory";
import { openJournal, readCommandState } from "@repo/session";
import { inspectWorkspace } from "@repo/tools";
import { workspaceIdentity } from "@repo/workspace";
import { verifyProposal } from "../src/modes/code.ts";
import { regressionEdit, regressionLesson, regressionTarget } from "../src/modes/regression.ts";

test("only a current reviewed lesson may propose an additive edit in its own test file", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "learning-check-")));
  try {
    const root = join(home, "shop");
    mkdirSync(root);
    const workspace = { root, identity: workspaceIdentity(root), protectedRoots: [] };
    const path = "price.test.ts";
    const before = 'test("cents",()=>expect(price(450)).toBe(4.5));';
    const source = "export const price=(n:number)=>n/100;";
    const suite = [
      'import {test,expect} from "bun:test";',
      'import {price} from "./price";',
      before,
    ].join("\n");
    writeFileSync(join(root, "price.ts"), source);
    writeFileSync(join(root, path), suite);
    using db = await openJournal({
      root,
      stateDir: join(home, "state"),
      scope: { kind: "project", profile: "default", account: null, worktreeId: fingerprint(root) },
    });
    const { conversationId } = readCommandState(db);
    const row = propose(db, {
      topic: fingerprint(path),
      jobId: crypto.randomUUID(),
      conversationId,
      text: "Prices in cents are divided by 100.",
      evidence: {
        constraint: null,
        correction: null,
        files: [{ path: "price.ts", hash: fingerprint(source), before: "n/10", after: "n/100" }],
        checks: [{ path, hash: fingerprint(suite), name: "cents" }],
      },
    });
    if (!row) throw new Error("Expected a draft");
    const command = `/memory test ${row.id}@1`;
    expect(regressionTarget(db, workspace, command)).toBeNull();
    decide(db, workspace, row.id, {
      kind: "approve",
      expectedStatus: "pending",
      expectedRevision: 1,
    });
    const target = regressionTarget(db, workspace, command);
    if (!target) throw new Error("Expected live test selection");
    expect(target.prompt).toContain(path);
    expect(regressionLesson(db, workspace, target)).toHaveLength(1);
    const edit = {
      before,
      after: `${before}\ntest("refund",()=>expect(price(-450)).toBe(-4.5));`,
      path,
    };
    expect(regressionEdit(target, [edit])).toBe(true);
    expect(regressionEdit(target, [edit, edit])).toBe(false);
    expect(regressionEdit(target, [{ ...edit, path: "price.ts" }])).toBe(false);
    expect(regressionEdit(target, [{ ...edit, after: edit.after.slice(before.length) }])).toBe(
      false,
    );
    const { files } = await inspectWorkspace(
      workspace,
      { tool: "read", path, start: 1, end: 3 },
      AbortSignal.timeout(5000),
    );
    const proposal = verifyProposal(
      workspace,
      operationKeySchema.parse("regression"),
      [edit],
      files,
      { text: "Cover refunds.", files },
    );
    expect(proposal.text).toContain("/apply regression");
    expect(await Bun.file(join(root, path)).text()).toBe(suite);
    db.run("UPDATE learning_settings SET recall=0");
    expect(regressionLesson(db, workspace, target)).toEqual([]);
    db.run("UPDATE learning_settings SET recall=1");
    writeFileSync(join(root, path), `${suite}\n`);
    expect(regressionLesson(db, workspace, target)).toEqual([]);
    expect(regressionTarget(db, workspace, command)).toBeNull();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
