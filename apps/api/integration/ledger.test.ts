import { afterAll, beforeAll, expect, test } from "bun:test";
import { migrateAccounts } from "@repo/account-db/migrations";
import {
  cancelOperation,
  commitOperation,
  finishAttempt,
  getOperation,
  heartbeatAttempt,
  reconcileAttempt,
  reserveOperation,
  startAttempt,
} from "@repo/account-db/operations";
import { verification } from "@repo/account-db/schema";
import { operationKeySchema, retryWindowMs } from "@repo/contracts/operations";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";

const database = await createTestDatabase();
const { db } = database;
const { signIn } = await testAccounts(db, "http://localhost:3000");
let owner: string;
let stranger: string;

beforeAll(async () => {
  await migrateAccounts(db);
  owner = (await signIn("owner")).user.id;
  stranger = (await signIn("stranger")).user.id;
});

afterAll(database.close);

function request(key: string) {
  return {
    userId: owner,
    kind: "model-call",
    key: operationKeySchema.parse(key),
    intent: { target: "test", input: "local-sensitive-content" },
  } satisfies Parameters<typeof reserveOperation>[1];
}

async function reserve(key: string) {
  const result = await reserveOperation(db, request(key));
  if (result.kind !== "created") throw new Error("Expected a fresh operation.");
  return { userId: owner, id: result.receipt.id };
}

const insertRecord: Parameters<typeof commitOperation>[2] = async (tx, operationId) => {
  const id = crypto.randomUUID();
  await tx.insert(verification).values({
    id,
    identifier: operationId,
    value: "test",
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  });
  return id;
};

test("simultaneous submissions commit exactly one SQL effect and return the same receipt", async () => {
  const input = request("simultaneous");
  const results = await Promise.all(
    Array.from({ length: 10 }, () => commitOperation(db, input, insertRecord)),
  );
  const first = results.find((result) => result.kind === "created");
  if (first?.kind !== "created") throw new Error("No operation was committed.");
  expect(first.receipt.status).toBe("succeeded");
  expect(results.filter((result) => result.kind === "replay")).toHaveLength(9);
  for (const result of results) expect(result).toMatchObject({ receipt: first.receipt });
  const records = await db.$client.query("SELECT id FROM verification WHERE identifier = $1", [
    first.receipt.id,
  ]);
  expect(records.rows).toEqual([{ id: first.receipt.resultId }]);
  const reordered = { input: input.intent.input, target: input.intent.target };
  const replay = await commitOperation(db, { ...input, intent: reordered }, insertRecord);
  expect(replay).toEqual({ kind: "replay", receipt: first.receipt });
  const conflict = await commitOperation(
    db,
    { ...input, intent: { ...reordered, target: "changed" } },
    insertRecord,
  );
  expect(conflict).toEqual({ kind: "conflict" });
  const rows = await db.$client.query("SELECT * FROM operations WHERE id = $1", [first.receipt.id]);
  expect(JSON.stringify(rows.rows)).not.toContain(input.intent.input);
});

test("a failed SQL effect rolls back both the operation and its target", async () => {
  const input = request("rollback");
  const id = crypto.randomUUID();
  await expect(
    commitOperation(db, input, async (tx) => {
      await insertRecord(tx, id);
      throw new Error("Aborted after insert");
    }),
  ).rejects.toThrow("Aborted after insert");
  const rolledBack = await db.$client.query("SELECT id FROM verification WHERE identifier = $1", [
    id,
  ]);
  expect(rolledBack.rowCount).toBe(0);
  await expect(commitOperation(db, input, async () => "x".repeat(129))).rejects.toThrow();
  expect((await commitOperation(db, input, insertRecord)).kind).toBe("created");
});

test("keys are scoped by account and kind; unrelated accounts cannot read or claim a job", async () => {
  const ref = await reserve("scope");
  const other = { ...ref, userId: stranger };
  expect(await getOperation(db, other)).toBeNull();
  expect(await startAttempt(db, other, 60_000)).toBeNull();
  expect(await cancelOperation(db, other)).toBe(false);
  expect((await reserveOperation(db, { ...request("scope"), userId: stranger })).kind).toBe(
    "created",
  );
  expect((await reserveOperation(db, { ...request("scope"), kind: "turn" })).kind).toBe("created");
  expect(await cancelOperation(db, ref)).toBe(true);
  expect(await startAttempt(db, ref, 60_000)).toBeNull();
  expect(await reserveOperation(db, request("scope"))).toMatchObject({
    kind: "replay",
    receipt: { status: "cancelled" },
  });
});

test("a stale lease requires evidence before another attempt can run", async () => {
  const ref = await reserve("expired-lease");
  const starts = await Promise.all([startAttempt(db, ref, 30_000), startAttempt(db, ref, 30_000)]);
  const leases = starts.filter((value) => value !== null);
  expect(leases).toHaveLength(1);
  const [lease] = leases;
  if (!lease) throw new Error("Missing lease.");
  expect(lease.attempt).toBe(1);
  expect(await heartbeatAttempt(db, lease, 60_000)).toBe(true);
  const forged = { ...lease, token: crypto.randomUUID() };
  expect(await heartbeatAttempt(db, forged, 10_000)).toBe(false);
  expect(await finishAttempt(db, forged, { status: "cancelled" })).toBe(false);
  expect(await finishAttempt(db, { ...lease, userId: stranger }, { status: "failed" })).toBe(false);
  expect(await reserveOperation(db, request("expired-lease"))).toMatchObject({
    kind: "replay",
    receipt: { status: "running", attempt: 1 },
  });
  await db.$client.query(
    "UPDATE operation_attempts SET lease_until = clock_timestamp() WHERE operation_id = $1",
    [ref.id],
  );
  expect(await heartbeatAttempt(db, lease, 60_000)).toBe(false);
  expect(await finishAttempt(db, lease, { status: "failed" })).toBe(false);
  expect(await reserveOperation(db, request("expired-lease"))).toMatchObject({
    kind: "replay",
    receipt: { status: "uncertain", attempt: 1 },
  });
  expect(await getOperation(db, ref)).toMatchObject({ status: "uncertain", attempt: 1 });
  expect(await startAttempt(db, ref, 60_000)).toBeNull();
  expect(await cancelOperation(db, ref)).toBe(false);
  await expect(
    reconcileAttempt(db, lease, { status: "not-applied", evidenceId: "" }),
  ).rejects.toThrow();
  expect(
    await reconcileAttempt(
      db,
      { ...lease, userId: stranger },
      {
        status: "failed",
        evidenceId: "wrong-owner",
      },
    ),
  ).toBe(false);
  const resolutions = await Promise.all(
    ["check-1", "check-2"].map((evidenceId) =>
      reconcileAttempt(db, lease, { status: "not-applied", evidenceId }),
    ),
  );
  expect(resolutions.filter(Boolean)).toHaveLength(1);
  const next = await startAttempt(db, ref, 60_000);
  if (!next) throw new Error("Missing second lease.");
  expect(next.attempt).toBe(2);
  expect(await finishAttempt(db, lease, { status: "succeeded", resultId: "stale" })).toBe(false);
  expect(await finishAttempt(db, next, { status: "succeeded", resultId: "current" })).toBe(true);
  expect(await finishAttempt(db, next, { status: "failed" })).toBe(false);
  expect(await getOperation(db, ref)).toEqual({
    id: ref.id,
    status: "succeeded",
    attempt: 2,
    resultId: "current",
  });
});

test("an uncertain remote effect is retained until resolved, even beyond the replay window", async () => {
  const ref = await reserve("unknown");
  const lease = await startAttempt(db, ref, 60_000);
  if (!lease) throw new Error("Missing lease.");
  expect(await finishAttempt(db, lease, { status: "uncertain" })).toBe(true);
  await db.$client.query(
    "UPDATE operations SET created_at = now() - interval '30 days' WHERE id = $1",
    [ref.id],
  );
  expect(await reserveOperation(db, request("unknown"))).toMatchObject({
    kind: "replay",
    receipt: { status: "uncertain" },
  });
  expect(
    await reconcileAttempt(db, lease, {
      status: "succeeded",
      resultId: "observed",
      evidenceId: "receipt-10",
    }),
  ).toBe(true);
  expect(await getOperation(db, ref)).toMatchObject({ status: "succeeded", resultId: "observed" });
  expect(await startAttempt(db, ref, 60_000)).toBeNull();
});

test("expired receipts never permit the same key to be executed again", async () => {
  const ref = await reserve("expired");
  const lease = await startAttempt(db, ref, 60_000);
  if (!lease) throw new Error("Missing lease.");
  expect(await finishAttempt(db, lease, { status: "failed" })).toBe(true);
  expect(await getOperation(db, ref)).toMatchObject({ status: "failed" });
  await db.$client.query(
    "UPDATE operations SET finished_at = clock_timestamp() - $2 * interval '1 millisecond' WHERE id = $1",
    [ref.id, retryWindowMs],
  );
  expect(await getOperation(db, ref)).toBeNull();
  expect(await reserveOperation(db, request("expired"))).toEqual({ kind: "expired" });
});
