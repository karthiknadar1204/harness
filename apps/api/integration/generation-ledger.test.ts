import { afterAll, beforeAll, expect, test } from "bun:test";
import { migrateAccounts } from "@repo/account-db/migrations";
import {
  captureGeneration,
  finishGeneration,
  getGeneration,
  getGenerationDigest,
  getReceiptTarget,
  listUsage,
  recoverReceipt,
  reserveGeneration,
  settleCharge,
} from "@repo/account-db/usage";
import type { Usage } from "@repo/contracts/generations";
import { modelIdSchema } from "@repo/contracts/models";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";

const database = await createTestDatabase();
const { db } = database;
const { signIn } = await testAccounts(db, "http://localhost:3000");
beforeAll(async () => await migrateAccounts(db));
afterAll(database.close);

async function account(name: string) {
  return (await signIn(name)).user.id;
}
function request(userId: string, key: string) {
  const callId = operationKeySchema.parse(key);
  return {
    userId,
    request: {
      callId,
      modelId: modelIdSchema.parse("openai/gpt-5-mini"),
      mode: "ask",
      purpose: "answer",
      messages: [{ role: "user", content: "sensitive prompt" }],
      maxOutputTokens: 128,
      tools: false,
    },
    pricing: { unit: "USD/token", input: "0.00000025", output: "0.000002" },
    provider: "openai",
    reservedUsd: "0.01",
    dailyLimitUsd: "0.02",
    requestsPerMinute: 5,
    leaseMs: 60000,
  } satisfies Parameters<typeof reserveGeneration>[1];
}
async function create(input: ReturnType<typeof request>) {
  const result = await reserveGeneration(db, input);
  if (result.kind !== "created") throw new Error(result.kind);
  return result;
}
const usage: Usage = {
  inputTokens: 15,
  outputTokens: 29,
  cacheReadTokens: 8,
  cacheWriteTokens: null,
  reasoningTokens: 10,
  costUsd: "0.000009125",
};
const pending = { ...usage, costUsd: null };
const success = {
  status: "succeeded",
  generationId: "gen_test",
  provider: "openai",
  usage,
} as const;

test("parallel reservations issue exactly one lease with price snapshot and no prompt", async () => {
  const userId = await account("parallel");
  const input = request(userId, "once");
  const results = await Promise.all(Array.from({ length: 10 }, () => reserveGeneration(db, input)));
  expect(results.filter((result) => result.kind === "created")).toHaveLength(1);
  expect(results.filter((result) => result.kind === "replay")).toHaveLength(9);
  expect(results.every((result) => result.kind === "created" || !("attempt" in result))).toBe(true);
  const { callId } = input.request;
  expect(await getGenerationDigest(db, { userId, callId })).toBe(fingerprint(input.request));
  expect(await getGeneration(db, { userId, callId })).toMatchObject({
    status: "running",
    callId,
    provider: "openai",
    generationId: null,
    usage: null,
  });
  const conflict = await reserveGeneration(db, {
    ...input,
    request: { ...input.request, purpose: "plan" },
  });
  expect(conflict).toEqual({ kind: "conflict" });
  const rows = await db.$client.query(
    "SELECT * FROM generations g JOIN operations o ON o.id=g.operation_id JOIN operation_attempts a ON a.operation_id=o.id WHERE o.user_id=$1",
    [userId],
  );
  expect(rows.rowCount).toBe(1);
  expect(JSON.stringify(rows.rows)).not.toContain("sensitive prompt");
  expect(rows.rows[0]).toMatchObject({
    pricing: input.pricing,
    purpose: "answer",
    reserved_usd: "0.01",
    currency: "USD",
  });
});

test("rate and daily limits serialize competing calls and rejected calls cost nothing", async () => {
  const userId = await account("daily");
  const submitted = await Promise.all(
    Array.from({ length: 8 }, (_, i) => reserveGeneration(db, request(userId, `daily-${i}`))),
  );
  expect(submitted.filter((r) => r.kind === "created")).toHaveLength(2);
  expect(submitted.filter((r) => r.kind === "quota-exceeded")).toHaveLength(6);
  expect(await listUsage(db, userId)).toHaveLength(2);
  expect(
    (await db.$client.query("SELECT 1 FROM operations WHERE user_id=$1", [userId])).rowCount,
  ).toBe(2);
  const limited = await account("minute");
  const first = { ...request(limited, "first"), requestsPerMinute: 1 };
  await create(first);
  expect((await reserveGeneration(db, first)).kind).toBe("replay");
  expect(
    (await reserveGeneration(db, { ...request(limited, "second"), requestsPerMinute: 1 })).kind,
  ).toBe("rate-limited");
  expect(await listUsage(db, limited)).toHaveLength(1);
});

test("only the current owner and attempt can publish a generation ID or finish a request", async () => {
  const userId = await account("owner");
  const other = await account("stranger");
  const input = request(userId, "scoped");
  const { callId } = input.request;
  const { attempt } = await create(input);
  expect(await getGeneration(db, { userId: other, callId })).toBeNull();
  expect(await getGenerationDigest(db, { userId: other, callId })).toBeNull();
  const forged = { ...attempt, userId: other };
  expect(await captureGeneration(db, forged, "wrong")).toBe(false);
  expect(await finishGeneration(db, forged, success)).toBe(false);
  expect(await captureGeneration(db, { ...attempt, token: crypto.randomUUID() }, "wrong")).toBe(
    false,
  );
  expect(await captureGeneration(db, attempt, "gen_test")).toBe(true);
  expect(await captureGeneration(db, attempt, "gen_test")).toBe(true);
  expect(await captureGeneration(db, attempt, "different")).toBe(false);
  expect(await getGeneration(db, { userId, callId })).toMatchObject({
    generationId: "gen_test",
    status: "running",
  });
  expect(await finishGeneration(db, attempt, success)).toBe(true);
  expect(await finishGeneration(db, attempt, success)).toBe(false);
  expect(await getGeneration(db, { userId, callId })).toMatchObject({ status: "succeeded", usage });
  expect((await reserveGeneration(db, input)).kind).toBe("replay");
  expect((await reserveGeneration(db, request(other, "scoped"))).kind).toBe("created");
});

test("unknown usage stays reserved until confirmed and distinct charges remain billable", async () => {
  const userId = await account("pending");
  const input = { ...request(userId, "bill"), dailyLimitUsd: "0.01" };
  const { attempt } = await create(input);
  const { callId } = input.request;
  expect(
    await finishGeneration(db, attempt, { ...success, generationId: "gen_bill", usage: pending }),
  ).toBe(true);
  const next = { ...request(userId, "next"), dailyLimitUsd: "0.01", reservedUsd: "0.009990875" };
  expect((await reserveGeneration(db, next)).kind).toBe("quota-exceeded");
  const receipt = {
    userId,
    callId,
    provider: "openai",
    source: "gateway",
    chargeId: "gen_bill",
    usage,
  };
  const charges = await Promise.all([settleCharge(db, receipt), settleCharge(db, receipt)]);
  expect(charges.sort()).toEqual(["duplicate", "settled"]);
  expect(await settleCharge(db, { ...receipt, usage: { ...usage, inputTokens: 50 } })).toBe(
    "conflict",
  );
  expect(await settleCharge(db, { ...receipt, usage: { ...usage, costUsd: "0.0000091250" } })).toBe(
    "duplicate",
  );
  expect(await settleCharge(db, { ...receipt, usage: { ...usage, costUsd: "1.00" } })).toBe(
    "conflict",
  );
  expect((await reserveGeneration(db, next)).kind).toBe("created");
  expect(await settleCharge(db, { ...receipt, chargeId: "gen_extra" })).toBe("settled");
  expect((await getGeneration(db, { userId, callId }))?.usage?.costUsd).toBe("0.00001825");
  expect(
    (await db.$client.query("SELECT * FROM generation_charges WHERE operation_id=$1", [attempt.id]))
      .rowCount,
  ).toBe(2);
  expect(await settleCharge(db, { ...receipt, userId: await account("outsider") })).toBe(
    "not-found",
  );
  expect(await settleCharge(db, { ...receipt, callId: next.request.callId })).toBe("conflict");
});

function receiptFor({ attempt, status }: Awaited<ReturnType<typeof create>>, generationId: string) {
  return {
    id: attempt.id,
    attempt: attempt.attempt,
    modelId: status.modelId,
    provider: status.provider,
    generationId,
    usage,
  };
}

const interrupted = {
  status: "uncertain",
  provider: "openai",
  generationId: null,
  usage: null,
} as const;

test("a lost receipt settles once without replaying or completing the interrupted call", async () => {
  const input = request(await account("recovery"), "lost-receipt");
  const call = await create(input);
  const receipt = receiptFor(call, "gen_recovered");
  expect(await recoverReceipt(db, receipt)).toBe("conflict");
  expect(await finishGeneration(db, call.attempt, interrupted)).toBe(true);
  expect(await getReceiptTarget(db, receipt.id)).toEqual({
    id: receipt.id,
    attempt: receipt.attempt,
    modelId: receipt.modelId,
    provider: receipt.provider,
    createdAt: call.status.createdAt,
    generationId: null,
    status: "uncertain",
    chargedUsd: null,
  });
  const results = await Promise.all([recoverReceipt(db, receipt), recoverReceipt(db, receipt)]);
  expect(results.sort()).toEqual(["duplicate", "settled"]);
  expect(
    await recoverReceipt(db, { ...receipt, usage: { ...usage, costUsd: "0.0000091250" } }),
  ).toBe("duplicate");
  expect(await reserveGeneration(db, input)).toMatchObject({
    kind: "replay",
    status: { status: "uncertain", generationId: receipt.generationId, usage },
  });
  expect(await recoverReceipt(db, { ...receipt, generationId: "gen_second" })).toBe("conflict");
  expect(await recoverReceipt(db, { ...receipt, usage: { ...usage, inputTokens: 50 } })).toBe(
    "conflict",
  );
  const charges = await db.$client.query(
    "SELECT charge_id, source, reconciled, amount_usd FROM generation_charges WHERE operation_id=$1",
    [receipt.id],
  );
  expect(charges.rows).toEqual([
    {
      charge_id: receipt.generationId,
      source: "gateway",
      reconciled: true,
      amount_usd: usage.costUsd,
    },
  ]);
});

test("recovery checks the expired attempt, provider, model and confirmed amount", async () => {
  const call = await create(request(await account("recovery-expired"), "orphan"));
  const receipt = receiptFor(call, "gen_expired");
  await db.$client.query(
    "UPDATE operation_attempts SET lease_until=clock_timestamp() WHERE operation_id=$1",
    [receipt.id],
  );
  const absent = crypto.randomUUID();
  expect(await getReceiptTarget(db, absent)).toBeNull();
  expect(await recoverReceipt(db, { ...receipt, id: absent })).toBe("not-found");
  for (const change of [
    { attempt: receipt.attempt + 1 },
    { provider: "azure" },
    { modelId: "openai/different" },
    { usage: pending },
  ]) {
    expect(await recoverReceipt(db, { ...receipt, ...change })).toBe("conflict");
  }
  await expect(
    recoverReceipt(db, { ...receipt, usage: { ...usage, costUsd: "-1" } }),
  ).rejects.toThrow();
  expect(await getReceiptTarget(db, receipt.id)).toMatchObject({
    generationId: null,
    chargedUsd: null,
    status: "uncertain",
  });
  expect(await recoverReceipt(db, receipt)).toBe("settled");
  expect(await getReceiptTarget(db, receipt.id)).toMatchObject({
    generationId: receipt.generationId,
    chargedUsd: usage.costUsd,
    status: "uncertain",
  });
});

test("recovery cannot move another owner's ID or charge or overwrite an existing one", async () => {
  const first = await create(request(await account("recorded"), "same"));
  const second = await create(request(await account("missing"), "same"));
  const receipt = receiptFor(second, "gen_captured");
  expect(
    await finishGeneration(db, first.attempt, { ...interrupted, generationId: "gen_captured" }),
  ).toBe(true);
  expect(await finishGeneration(db, second.attempt, interrupted)).toBe(true);
  expect(await recoverReceipt(db, receiptFor(first, "gen_other"))).toBe("conflict");
  expect(await recoverReceipt(db, receipt)).toBe("conflict");
  expect(
    await settleCharge(db, {
      userId: first.attempt.userId,
      callId: first.status.callId,
      source: "gateway",
      provider: first.status.provider,
      chargeId: "gen_charge",
      usage,
    }),
  ).toBe("settled");
  expect(await recoverReceipt(db, receiptFor(second, "gen_charge"))).toBe("conflict");
  expect(await getReceiptTarget(db, receipt.id)).toMatchObject({
    generationId: null,
    chargedUsd: null,
  });
  expect(
    await settleCharge(db, {
      userId: second.attempt.userId,
      callId: second.status.callId,
      source: "gateway",
      provider: second.status.provider,
      chargeId: "gen_other",
      usage,
    }),
  ).toBe("settled");
  expect(await recoverReceipt(db, receiptFor(second, "gen_extra2"))).toBe("conflict");
  expect(await getReceiptTarget(db, receipt.id)).toMatchObject({
    generationId: null,
    chargedUsd: usage.costUsd,
  });
});

test("an expired lease or interrupted stream cannot trigger another dispatch", async () => {
  const userId = await account("lost");
  const input = request(userId, "lost");
  const { attempt } = await create(input);
  await db.$client.query(
    "UPDATE operation_attempts SET lease_until=clock_timestamp() WHERE operation_id=$1",
    [attempt.id],
  );
  expect(await captureGeneration(db, attempt, "late")).toBe(false);
  expect(await finishGeneration(db, attempt, success)).toBe(false);
  expect(await getGeneration(db, { userId, callId: input.request.callId })).toMatchObject({
    status: "uncertain",
  });
  expect(await reserveGeneration(db, input)).toMatchObject({
    kind: "replay",
    status: { status: "uncertain" },
  });
  const second = await create(request(userId, "interrupted"));
  expect(
    await finishGeneration(db, second.attempt, {
      status: "uncertain",
      provider: "openai",
      generationId: "gen_lost",
      usage: null,
    }),
  ).toBe(true);
  expect((await reserveGeneration(db, request(userId, "third"))).kind).toBe("quota-exceeded");
  expect((await listUsage(db, userId)).every((row) => row.status === "uncertain")).toBe(true);
});

test("concurrent announcements bind the Gateway ID to only one account and attempt", async () => {
  const userId = await account("binding");
  const first = await create(request(userId, "bind"));
  const another = await create(request(userId, "bind-second"));
  const lock = await db.$client.connect();
  const ids = ["gen_bind_one", "gen_bind_two"];
  try {
    await lock.query("BEGIN");
    await lock.query("SELECT 1 FROM operations WHERE id=$1 FOR UPDATE", [first.attempt.id]);
    const captures = ids.map((id) => captureGeneration(db, first.attempt, id));
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const waiters = await lock.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
      );
      if (waiters.rowCount === 2) break;
      await lock.query("SELECT pg_stat_clear_snapshot()");
      await Bun.sleep(10);
    }
    await lock.query("COMMIT");
    const results = await Promise.all(captures);
    expect(results.filter(Boolean)).toHaveLength(1);
    const id = ids[results.indexOf(true)];
    if (!id) throw new Error("Missing generation ID");
    expect(await captureGeneration(db, another.attempt, id)).toBe(false);
    expect(await getGeneration(db, { userId, callId: first.status.callId })).toMatchObject({
      generationId: id,
    });
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
});

test("a preflight cancellation releases its exact hold without inviting another dispatch", async () => {
  const userId = await account("preflight");
  const input = { ...request(userId, "no-dispatch"), dailyLimitUsd: "0.01" };
  const { attempt } = await create(input);
  const zero = {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: "0",
  };
  expect(
    await finishGeneration(db, attempt, {
      status: "cancelled",
      generationId: null,
      usage: zero,
      provider: "openai",
    }),
  ).toBe(true);
  expect(await reserveGeneration(db, input)).toMatchObject({
    kind: "replay",
    status: { status: "cancelled", usage: zero },
  });
  expect(
    (await reserveGeneration(db, { ...request(userId, "new"), dailyLimitUsd: "0.01" })).kind,
  ).toBe("created");
});

test("an unidentifiable cost does not release funds and terminal keys expire without reuse", async () => {
  const userId = await account("expired");
  const input = { ...request(userId, "ambiguous"), dailyLimitUsd: "0.01" };
  const { attempt } = await create(input);
  expect(await finishGeneration(db, attempt, { ...success, generationId: null })).toBe(true);
  expect(await getGeneration(db, { userId, callId: input.request.callId })).toMatchObject({
    usage: pending,
  });
  expect(
    (await reserveGeneration(db, { ...request(userId, "insufficient"), dailyLimitUsd: "0.01" }))
      .kind,
  ).toBe("quota-exceeded");
  await db.$client.query(
    "UPDATE operations SET finished_at=clock_timestamp()-interval '8 days' WHERE id=$1",
    [attempt.id],
  );
  expect(await reserveGeneration(db, input)).toEqual({ kind: "expired" });
});

test("rate and spend limits roll over independently of retained receipts", async () => {
  const userId = await account("rollover");
  const { attempt } = await create({
    ...request(userId, "old"),
    requestsPerMinute: 1,
    dailyLimitUsd: "0.01",
  });
  const next = { ...request(userId, "new"), requestsPerMinute: 1, dailyLimitUsd: "0.01" };
  expect((await reserveGeneration(db, next)).kind).toBe("rate-limited");
  await db.$client.query(
    "UPDATE operations SET created_at=clock_timestamp()-interval '2 minutes' WHERE id=$1",
    [attempt.id],
  );
  expect((await reserveGeneration(db, next)).kind).toBe("quota-exceeded");
  await db.$client.query(
    "UPDATE operations SET created_at=clock_timestamp()-interval '25 hours' WHERE id=$1",
    [attempt.id],
  );
  expect((await reserveGeneration(db, next)).kind).toBe("created");
  expect(await listUsage(db, userId)).toHaveLength(2);
});
