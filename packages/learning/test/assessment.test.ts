import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelIdSchema } from "@repo/contracts/models";
import { fingerprint } from "@repo/contracts/operations";
import { decide, lessons } from "@repo/memory";
import { immediate, openJournal, readCommandState } from "@repo/session";
import { workspaceIdentity } from "@repo/workspace";
import { assessmentPacket, assessmentVerdict, reviewStats, runReview } from "../src/index.ts";
import { enqueue } from "../src/queue.ts";
import {
  assessmentStats,
  assessmentStatus,
  assessmentUsage,
  finishAssessment,
  reconcileAssessmentUsage,
  reserveAssessment,
} from "../src/receipts.ts";

const path = "receipt.ts";
const testPath = "receipt.test.ts";
const before = "export const amount = 10;";
const after = "export const amount = 100;";
const name = "receipt amount";
const constraint = "Keep the existing export.";
const correction = "Return the amount in cents.";
const suite = [
  'import {expect,test} from "bun:test";',
  'import {amount} from "./receipt";',
  'test("receipt amount",()=>expect(amount).toBe(100));',
].join("\n");

async function checkout() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-assessment-")));
  const root = join(home, "shop");
  mkdirSync(root);
  const stateDir = join(home, "state");
  const db = await openJournal({
    root,
    stateDir,
    scope: { kind: "project", account: null, profile: "review", worktreeId: fingerprint(root) },
  });
  const { conversationId } = readCommandState(db);
  const workspace = { root, identity: workspaceIdentity(root), protectedRoots: [stateDir] };
  const source = join(root, path);
  const check = join(root, testPath);
  writeFileSync(check, suite);
  function run(code: string) {
    writeFileSync(source, code);
    return Bun.spawnSync([process.execPath, "test", "./receipt.test.ts"], {
      cwd: root,
      timeout: 5000,
    }).exitCode;
  }
  expect(run(before)).toBe(1);
  expect(run(after)).toBe(0);
  db.run("UPDATE learning_settings SET enabled=1");
  const jobId = immediate(db, () =>
    enqueue(db, conversationId, fingerprint([before, after]), {
      constraint,
      correction,
      files: [{ path, before, after, hash: fingerprint(after) }],
      checks: [{ path: testPath, name, hash: fingerprint(suite) }],
    }),
  );
  if (!jobId) throw new Error("Missing source job.");
  expect(runReview(db)).toBe("proposed");
  const [lesson] = lessons(db);
  if (!lesson) throw new Error("Missing candidate.");
  const { id, revision } = lesson;
  const packet = () => assessmentPacket(db, workspace, id, revision);
  return {
    db,
    workspace,
    source,
    check,
    lesson,
    jobId,
    packet,
    [Symbol.dispose]() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("the assessment discloses only the selected candidate and bounded evidence and leaves it pending", async () => {
  using f = await checkout();
  const stats = reviewStats(f.db);
  const { jobId, content } = f.packet();
  expect(jobId).toBe(f.jobId);
  expect(Buffer.byteLength(content)).toBeLessThanOrEqual(8192);
  expect(JSON.parse(content)).toEqual({
    proposal: f.lesson.text,
    constraint,
    correction,
    files: [{ path, before, after }],
    checks: [{ path: testPath, name, original: "failed", edited: "passed" }],
  });
  for (const internal of [
    jobId,
    f.lesson.id,
    f.lesson.conversationId,
    f.lesson.topic,
    f.workspace.root,
    fingerprint(after),
    fingerprint(suite),
    suite,
  ])
    expect(content).not.toContain(internal);
  expect(f.packet()).toEqual({ jobId, content });
  expect(lessons(f.db)).toEqual([f.lesson]);
  expect(reviewStats(f.db)).toEqual(stats);
});

test("a pending assessment requires the current source, test, workspace, job and learning preference", async () => {
  using f = await checkout();
  const { db, source, check, workspace, lesson, packet } = f;
  db.run("UPDATE learning_settings SET enabled=0");
  expect(packet).toThrow("Learning paused");
  db.run("UPDATE learning_settings SET enabled=1");
  expect(() =>
    assessmentPacket(db, { ...workspace, identity: null }, lesson.id, lesson.revision),
  ).toThrow("pending lesson");
  writeFileSync(source, before);
  expect(packet).toThrow("pending lesson");
  writeFileSync(source, after);
  writeFileSync(check, `${suite}\n`);
  expect(packet).toThrow("pending lesson");
  writeFileSync(check, suite);
  expect(packet().jobId).toBe(lesson.jobId);
  db.run("UPDATE learning_jobs SET status='skipped' WHERE id=?", [lesson.jobId]);
  expect(packet).toThrow("pending lesson");
  db.run("UPDATE learning_jobs SET status='proposed' WHERE id=?", [lesson.jobId]);
  db.run("UPDATE memory_revisions SET text=? WHERE id=?", ["sensitive\u202etext", lesson.id]);
  expect(packet).toThrow("Could not validate the lesson or its evidence. Check /memory review.");
});

test("edits invalidate the previous assessment target and approved lessons cannot be resubmitted", async () => {
  using f = await checkout();
  const { db, workspace, lesson, packet } = f;
  const edited = decide(db, workspace, lesson.id, {
    kind: "edit",
    text: "Verify the returned receipt amount in cents.",
    expectedRevision: lesson.revision,
    expectedStatus: "pending",
  });
  if (!edited) throw new Error("Missing updated candidate.");
  expect(packet).toThrow("pending lesson");
  const revised = () => assessmentPacket(db, workspace, edited.id, edited.revision);
  expect(revised().content).toContain(edited.text);
  expect(revised().content).not.toContain(lesson.text);
  decide(db, workspace, edited.id, {
    kind: "approve",
    expectedRevision: edited.revision,
    expectedStatus: "pending",
  });
  expect(revised).toThrow("pending lesson");
});

test("assessment accepts only a single supported or skip verdict", () => {
  expect(assessmentVerdict("supported\n")).toBe("supported");
  expect(assessmentVerdict(" skip ")).toBe("skip");
  expect(assessmentVerdict('{"verdict":"supported"}')).toBe("supported");
  expect(assessmentVerdict('{\n "verdict": "skip"\n}')).toBe("skip");
  for (const invalid of [
    "",
    "supported.",
    "SUPPORTED",
    "\u200bsupported",
    "supported\u2028",
    "supported\nskip",
    "skip because the checks failed",
    '{"verdict":"skip","verdict":"supported"}',
    '{"verdict":"supported","text":"edit the file"}',
    '{"verdict":true}',
    '"supported"',
    `${" ".repeat(130)}supported`,
  ])
    expect(assessmentVerdict(invalid)).toBeNull();
});

test("a model review is reserved once and a stale claim cannot replace its result", async () => {
  using f = await checkout();
  const { db, jobId } = f;
  const route = {
    provider: "local",
    modelId: modelIdSchema.parse("local/receipt"),
    revision: 1,
    destination: "http://127.0.0.1:11434",
  } as const;
  const reserve = () => immediate(db, () => reserveAssessment(db, jobId, route));
  const claim = reserve();
  expect(assessmentStatus(db, jobId, route)).toBe("started");
  expect(reserve).toThrow("already requested");
  expect(assessmentStatus(db, jobId, { ...route, revision: 2 })).toBeUndefined();
  expect(
    assessmentStatus(db, jobId, { ...route, destination: "http://localhost:9000" }),
  ).toBeUndefined();
  finishAssessment(db, claim, { status: "supported", usage: null });
  expect(() => finishAssessment(db, claim, { status: "skip", usage: null })).toThrow(
    "receipt changed",
  );
  expect(assessmentStatus(db, jobId, route)).toBe("supported");
  expect(assessmentStats(db)).toEqual({ calls: 1, unknown: 0 });
  expect([...assessmentUsage(db, f.lesson.conversationId)]).toMatchObject([
    { callId: `review-${fingerprint({ jobId, route })}`, status: "supported", usage: null },
  ]);
  expect([...assessmentUsage(db, crypto.randomUUID())]).toEqual([]);
  expect(lessons(db)).toEqual([f.lesson]);
  expect(reviewStats(db).costUsd).toBe(0);
});

test("a delayed managed review receipt updates only its conversation and preserves the verdict", async () => {
  using f = await checkout();
  const { db, jobId, lesson } = f;
  const route = {
    provider: "managed",
    modelId: modelIdSchema.parse("openai/gpt-5-mini"),
    revision: 1,
    destination: "http://127.0.0.1:3000",
  } as const;
  const claim = immediate(db, () => reserveAssessment(db, jobId, route));
  const receipt = {
    callId: claim.receipt.callId,
    modelId: route.modelId,
    purpose: "answer",
    status: "succeeded",
    provider: "openai",
    generationId: "gen-1",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    usage: {
      inputTokens: 35,
      outputTokens: 2,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      costUsd: "0.000021",
    },
  } as const;
  expect(reconcileAssessmentUsage(db, lesson.conversationId, receipt)).toBeFalse();
  finishAssessment(db, claim, { status: "supported", usage: null });
  expect(reconcileAssessmentUsage(db, crypto.randomUUID(), receipt)).toBeFalse();
  expect(assessmentStats(db)).toEqual({ calls: 1, unknown: 1 });
  expect(reconcileAssessmentUsage(db, lesson.conversationId, receipt)).toBeTrue();
  expect(reconcileAssessmentUsage(db, lesson.conversationId, receipt)).toBeTrue();
  expect([...assessmentUsage(db, lesson.conversationId)]).toMatchObject([
    { status: "supported", usage: receipt.usage },
  ]);
  expect(assessmentStats(db)).toEqual({ calls: 1, unknown: 0 });
  expect(reviewStats(db).costUsd).toBe(Number(receipt.usage.costUsd));
});
