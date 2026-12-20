import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelIdSchema } from "@repo/contracts/models";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import { reviewStats } from "@repo/learning";
import { beginContext, finishContext, openJournal, readReport } from "@repo/session";
import { source, startEdit } from "@repo/tools";
import { projectVersion } from "@repo/workspace";
import { sandboxImage } from "@repo/workspace/sandbox";
import { prepareVerification } from "../src/index.ts";
import { codeSession } from "./checkout.ts";

const installed =
  Bun.which("docker") &&
  Bun.spawnSync(
    ["docker", "--host=unix:///var/run/docker.sock", "image", "inspect", sandboxImage],
    { timeout: 5000 },
  ).success;
const live = test.skipIf(!installed && process.env.HARNESS_REQUIRE_SANDBOX !== "1");
const testPath = "receipt.test.ts";
const sourcePath = "money.ts";
const original = "export const fraction = (n:number) => String(n % 100);";
const edited = 'export const fraction = (n:number) => String(n % 100).padStart(2, "0");';
const suite = [
  'import {expect,test} from "bun:test";',
  'import {fraction} from "./money.ts";',
  'test("receipt amounts use two digits",()=>{',
  '  console.error("unrelated diagnostic");',
  '  expect(fraction(105)).toBe("05");',
  "});",
  'test("existing two digits stay correct",()=>expect(fraction(123)).toBe("23"));',
].join("\n");

async function checkout() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-review-")));
  const root = join(home, "shop");
  mkdirSync(root);
  const result = Bun.spawnSync(["git", "init", "-q"], { cwd: root });
  if (!result.success) throw new Error(result.stderr.toString());
  writeFileSync(join(root, sourcePath), original);
  writeFileSync(join(root, testPath), suite);
  const context = await codeSession(root, join(home, "state"));
  const { db } = context;
  function proposal(prompt: string, before: string, after: string) {
    const key = operationKeySchema.parse(crypto.randomUUID());
    const run = beginContext(db, {
      state: context.state,
      prompt,
      key,
      cwd: "",
      modelId: modelIdSchema.parse("local/small"),
      connection: "local",
      destination: "http://127.0.0.1:1",
      selection: null,
    });
    if (run.kind !== "created") throw new Error(run.kind);
    const { version } = source(context.workspace, sourcePath);
    finishContext(db, run.turn, {
      reason: "complete",
      projectVersion: projectVersion(context.workspace),
      files: [{ path: sourcePath, start: 1, end: 1, version }],
      edits: [{ path: sourcePath, before, after }],
      events: [
        { type: "start", seq: 1, callId: key },
        { type: "text", seq: 2, callId: key, text: "Proposed change." },
        {
          type: "finish",
          seq: 3,
          callId: key,
          reason: "stop",
          usage: {
            inputTokens: null,
            outputTokens: null,
            costUsd: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            reasoningTokens: null,
          },
        },
      ],
    });
    const action = startEdit(context, { kind: "proposal", key });
    if (action.kind !== "review") throw new Error(action.message);
    expect(action.respond("approve").applied).toBe(run.turn.id);
    return run.turn.id;
  }
  function edit(before: string, after: string) {
    const action = startEdit(context, {
      kind: "patch",
      edits: [{ path: sourcePath, before, after }],
    });
    if (action.kind !== "review") throw new Error(action.message);
    const { applied } = action.respond("approve");
    if (!applied) throw new Error("Missing applied edit.");
    return applied;
  }
  return {
    context,
    edit,
    proposal,
    [Symbol.dispose]() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

live(
  "a verified repair yields one scoped pending lesson with just the corrected assertions",
  async () => {
    using f = await checkout();
    const { db, state, options } = f.context;
    const turn = f.edit(original, edited);
    const check = () => prepareVerification(f.context, [turn], testPath, []);
    expect((await check().respond("approve")).verdict).toBe("fixed");
    expect(reviewStats(db).proposed).toBe(0);
    db.run("UPDATE learning_settings SET enabled=1 WHERE id=1");
    expect((await check().respond("cancel")).verdict).toBe("skipped");
    expect(db.query("SELECT 1 FROM learning_jobs").get()).toBeNull();
    const result = await check().respond("approve");
    expect(result).toMatchObject({ verdict: "fixed", learning: "proposed" });
    expect(readReport(db, state.conversationId, turn)).toBe(result.text);
    expect((await check().respond("approve")).learning).toBeUndefined();
    using reader = await openJournal(options);
    expect(reviewStats(reader)).toEqual({
      queued: 0,
      running: 0,
      skipped: 0,
      failed: 0,
      proposed: 1,
      costUsd: 0,
    });
    expect(reader.query("SELECT attempt,evidence,digest FROM learning_jobs").all()).toEqual([
      { attempt: 1, evidence: null, digest: null },
    ]);
    const row = reader
      .query<{ status: string; text: string; evidence: string }, []>(
        "SELECT status,text,evidence FROM memory_revisions",
      )
      .get();
    if (!row) throw new Error("Missing candidate");
    expect(row.status).toBe("pending");
    expect(row.text).toContain("receipt amounts use two digits");
    expect(row.text).toContain("padStart");
    expect(JSON.parse(row.evidence)).toEqual({
      constraint: null,
      correction: null,
      files: [{ path: sourcePath, before: original, after: edited, hash: fingerprint(edited) }],
      checks: [
        { path: testPath, name: "receipt amounts use two digits", hash: fingerprint(suite) },
      ],
    });
    expect(JSON.stringify(row)).not.toContain("unrelated diagnostic");
    const routine = f.edit("n % 100", "(n % 100)");
    expect(
      (await prepareVerification(f.context, [routine], testPath, []).respond("approve")).verdict,
    ).toBe("passed");
    expect(reader.query("SELECT count(*) AS jobs FROM learning_jobs").get()).toEqual({ jobs: 1 });
  },
  60000,
);

live(
  "a broken review store cannot roll back verified combined repairs or their reports",
  async () => {
    using f = await checkout();
    const { db, state } = f.context;
    db.run("UPDATE learning_settings SET enabled=1 WHERE id=1");
    const first = f.edit("n % 100", "n % 10");
    const second = f.edit("String(n % 10)", 'String(n % 100).padStart(2, "0")');
    const verify = () =>
      prepareVerification(f.context, [first, second], testPath, []).respond("approve");
    db.exec("DROP TABLE learning_jobs");
    const result = await verify();
    expect(result.verdict).toBe("fixed");
    expect(result.learning).toBeUndefined();
    expect(readReport(db, state.conversationId, first)).toBe(result.text);
    expect(db.query("SELECT 1 FROM memory_revisions").get()).toBeNull();
  },
  30000,
);

live(
  "a verified multi-turn proposal keeps redacted constraints and the latest correction",
  async () => {
    using f = await checkout();
    const { db } = f.context;
    db.run("UPDATE learning_settings SET enabled=1");
    const first = f.proposal(
      "Keep the public function name.\napi_key=private-value",
      "n % 100",
      "n % 10",
    );
    const second = f.proposal(
      "Always show two fractional digits.",
      "String(n % 10)",
      'String(n % 100).padStart(2, "0")',
    );
    const result = await prepareVerification(f.context, [first, second], testPath, []).respond(
      "approve",
    );
    expect(result).toMatchObject({ verdict: "fixed", learning: "proposed" });
    const packet = db
      .query<{ evidence: string }, []>("SELECT evidence FROM memory_revisions")
      .get();
    if (!packet) throw new Error("Missing verified evidence.");
    expect(JSON.parse(packet.evidence)).toMatchObject({
      constraint: "Keep the public function name.",
      correction: "Always show two fractional digits.",
      files: [{ before: original, after: edited }],
    });
    expect(packet.evidence).not.toContain("private-value");
    expect(packet.evidence).not.toContain("unrelated diagnostic");
  },
  30000,
);
