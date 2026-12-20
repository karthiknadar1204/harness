import { afterAll, beforeAll, expect, test } from "bun:test";
import { migrateAccounts } from "@repo/account-db/migrations";
import { finishGeneration, reserveGeneration, settleCharge } from "@repo/account-db/usage";
import { claimPendingUsage } from "@repo/account-db/usage-report";
import { generationRequestSchema, type Usage } from "@repo/contracts/generations";
import { type UsagePurpose, usageReportSchema } from "@repo/contracts/usage";
import { createApp } from "../src/app.ts";
import { listen } from "../src/listen.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";

const database = await createTestDatabase();
const { db } = database;
const { auth, signIn, login } = await testAccounts(db, "http://localhost:3000");
const server = listen(createApp({ auth, db }), 0);
const endpoint = new URL("/v1/usage/report", server.url);
const dates = { from: "2024-02-29", to: "2024-03-01" };
const period = new URLSearchParams(dates);
const model = "openai/gpt-5-mini";
const provider = "openai";
const receipt: Usage = {
  inputTokens: 18,
  outputTokens: 8,
  cacheReadTokens: 3,
  cacheWriteTokens: 2,
  reasoningTokens: 4,
  costUsd: "0.000000000000000019",
};

beforeAll(() => migrateAccounts(db));
afterAll(async () => {
  await server.stop(true);
  await database.close();
});

async function report(headers: Headers, query: string) {
  const response = await fetch(`${endpoint}?${query}`, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const body = await response.text();
  expect(body).not.toMatch(/sensitive|provider-secret|generationId|userId|fingerprint/);
  return usageReportSchema.parse(JSON.parse(body));
}

async function reserve(
  userId: string,
  key: string,
  modelId: string,
  activity: UsagePurpose | undefined,
  at: string,
  system?: string,
) {
  const request = generationRequestSchema.parse({
    callId: key,
    modelId,
    ...(activity ? { activity } : {}),
    mode: "ask",
    purpose: "answer",
    tools: false,
    messages: [
      ...(system ? [{ role: "system", content: system }] : []),
      { role: "user", content: "sensitive prompt" },
    ],
    maxOutputTokens: 128,
  });
  const result = await reserveGeneration(db, {
    userId,
    request,
    pricing: { unit: "USD/token", input: "0.00000025", output: "0.000002" },
    provider,
    reservedUsd: "0.025",
    requestsPerMinute: 20,
    leaseMs: 60000,
  });
  if (result.kind !== "created") throw new Error(result.kind);
  await db.$client.query("UPDATE operations SET created_at=$1 WHERE id=$2", [
    at,
    result.attempt.id,
  ]);
  const generationId = `provider-secret-${result.attempt.id}`;
  return {
    charge: { userId, callId: request.callId, provider, source: "gateway", chargeId: generationId },
    async finish(usage: Usage) {
      expect(
        await finishGeneration(db, result.attempt, {
          status: "succeeded",
          provider,
          generationId,
          usage,
        }),
      ).toBe(true);
    },
  };
}

test("a custom request ID resembling a review stays in coding usage", async () => {
  const { user, headers } = await signIn("usage-custom-id");
  const key = `review-${"a".repeat(64)}`;
  const legacy = `review-${"b".repeat(64)}`;
  const at = "2024-02-29T12:00:00Z";
  const prompt = await reserve(user.id, key, model, undefined, at);
  const lesson = await reserve(user.id, "lesson", model, "learning", at);
  const review = await reserve(user.id, legacy, model, undefined, at, "Assess the lesson.");
  for (const call of [prompt, lesson, review]) await call.finish(receipt);
  const coding = await report(headers, `${period}&purpose=coding`);
  const learning = await report(headers, `${period}&purpose=learning`);
  expect(coding.recent.map((row) => row.callId)).toEqual([prompt.charge.callId]);
  expect(learning.recent.map((row) => row.callId).sort()).toEqual([
    lesson.charge.callId,
    review.charge.callId,
  ]);
});

test("filters require a session and reject malformed or ambiguous ranges and owner overrides", async () => {
  expect((await fetch(endpoint)).status).toBe(401);
  const { headers } = await signIn("usage-filters");
  for (const query of [
    "from=2025-02-29",
    "to=",
    "from=2024-01-01&to=2025-01-01",
    "from=2024-04-01&to=2024-03-31",
    "to=2024-01-01&to=2024-01-01",
    "model=*",
    "purpose=other",
    "userId=foreign",
    "timezone=local",
  ]) {
    const response = await fetch(`${endpoint}?${query}`, { headers });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request" });
  }
  const empty = await report(headers, "");
  expect(empty).toMatchObject({
    totals: { calls: 0, costUsd: "0", pending: 0 },
    byDay: [],
    byModel: [],
    byPurpose: [],
    recent: [],
    models: [],
  });
});

test("UTC reports count a receipt once across sessions and separate pending and reconciled amounts", async () => {
  const { headers, user } = await signIn("usage-report");
  const id = user.id;
  const other = await signIn("other-usage-report");
  const second = "test/alternate";
  const firstAt = "2024-02-29T00:00:00Z";
  const lastAt = "2024-03-01T23:59:59.999Z";
  const first = await reserve(id, "first", model, "coding", firstAt);
  await first.finish(receipt);
  await (await reserve(id, "early", model, "plan", "2024-02-28T23:59:59.999Z")).finish(receipt);
  await (await reserve(id, "late", model, "plan", "2024-03-02T00:00:00Z")).finish(receipt);
  const pending = await reserve(id, "delegate", second, "delegation", lastAt);
  await pending.finish({ ...receipt, costUsd: null });
  const lesson = await reserve(id, "lesson", model, "learning", "2024-03-01T00:00:00Z");
  await lesson.finish({ ...receipt, costUsd: null });
  const summary = await reserve(id, "compact", second, "summary", "2024-03-01T01:00:00Z");
  await summary.finish({ ...receipt, inputTokens: null, costUsd: "0" });
  const foreign = await reserve(other.user.id, "first", "private/model", "coding", firstAt);
  await foreign.finish({ ...receipt, costUsd: "0.4" });

  const previous = await report(headers, period.toString());
  expect(previous.totals).toMatchObject({
    calls: 4,
    settled: 2,
    reservedUsd: "0.05",
    reconciled: 0,
  });
  expect(
    (await claimPendingUsage(db, { userId: id, ...dates, purpose: "learning" })).map((r) =>
      String(r.callId),
    ),
  ).toEqual(["lesson"]);
  const late = { ...lesson.charge, usage: { ...receipt, costUsd: "0.0003" } };
  const adjustment = {
    ...first.charge,
    source: "correction",
    usage: { ...receipt, costUsd: "0.01" },
  };
  expect(await settleCharge(db, { ...first.charge, usage: receipt })).toBe("duplicate");
  for (const charge of [late, adjustment]) {
    const results = await Promise.all([settleCharge(db, charge), settleCharge(db, charge)]);
    expect(results.sort()).toEqual(["duplicate", "settled"]);
  }
  const current = await report((await login(id)).headers, period.toString());
  expect(current.totals).toEqual({
    calls: 4,
    settled: 3,
    pending: 1,
    unknownTokens: 1,
    inputTokens: 54,
    outputTokens: 32,
    cacheReadTokens: 12,
    cacheWriteTokens: 8,
    reasoningTokens: 16,
    reconciled: 2,
    costUsd: "0.010300000000000019",
    reservedUsd: "0.025",
    adjustmentUsd: "0.0103",
  });
  expect(current.byDay.map((r) => [r.day, r.calls])).toEqual([
    ["2024-02-29", 1],
    ["2024-03-01", 3],
  ]);
  expect(current.models.map(String)).toEqual([model, second]);
  expect(current.byModel.map((r) => [String(r.modelId), r.calls])).toEqual([
    [model, 2],
    [second, 2],
  ]);
  expect(current.byPurpose.map((r) => r.purpose)).toEqual([
    "coding",
    "delegation",
    "learning",
    "summary",
  ]);
  expect(current.recent[0]).toMatchObject({
    callId: "delegate",
    createdAt: lastAt,
    inputTokens: null,
    costUsd: null,
    reservedUsd: "0.025",
  });
  expect(current.recent.at(-1)).toMatchObject({
    callId: "first",
    reconciled: true,
    costUsd: "0.010000000000000019",
    reservedUsd: null,
  });
  const filtered = await report(headers, `${period}&model=${model}&purpose=learning`);
  expect(filtered.models).toEqual(current.models);
  expect(filtered.totals).toMatchObject({ calls: 1, settled: 1, costUsd: "0.0003", reconciled: 1 });
  expect((await report(other.headers, period.toString())).totals).toMatchObject({
    calls: 1,
    costUsd: "0.4",
  });
});

test("concurrent refreshes claim disjoint receipts and retry unavailable ones after other calls", async () => {
  const { user } = await signIn("pending-receipts");
  const scope = { userId: user.id, ...dates };
  for (let i = 0; i < 9; i++) {
    const call = await reserve(user.id, `receipt-${i}`, model, "coding", "2024-03-01T00:00:00Z");
    await call.finish({ ...receipt, costUsd: null });
  }
  const groups = await Promise.all([claimPendingUsage(db, scope), claimPendingUsage(db, scope)]);
  expect(groups.map((g) => g.length)).toEqual([4, 4]);
  const last = await claimPendingUsage(db, { userId: user.id });
  expect(last).toHaveLength(1);
  expect(new Set([...groups.flat(), ...last].map((r) => r.callId)).size).toBe(9);
  expect(await claimPendingUsage(db, scope)).toEqual([]);
  await db.$client.query(
    "UPDATE generations SET receipt_checked_at=now() - interval '1 minute' WHERE operation_id IN (SELECT id FROM operations WHERE user_id=$1)",
    [user.id],
  );
  expect(await claimPendingUsage(db, scope)).toHaveLength(4);
});

test("totals include every generation beyond the recent request and legacy usage limits", async () => {
  const { headers, user } = await signIn("large-report");
  await db.$client.query(
    `
    WITH ops AS (
      INSERT INTO operations (user_id, kind, key, fingerprint, status, attempt, created_at)
      SELECT $1,'model-call','bulk-'||n,repeat('a',64),'running',1,
             '2024-02-29T01:00Z'::timestamptz + n * interval '1 second'
      FROM generate_series(1,1001) n RETURNING id
    ), attempts AS (
      INSERT INTO operation_attempts (operation_id, attempt, lease_until)
      SELECT id, 1, now() - interval '1 minute' FROM ops RETURNING operation_id
    )
    INSERT INTO generations (operation_id, model_id, purpose, activity, mode, max_output_tokens, pricing, provider, currency, reserved_usd)
    SELECT operation_id, $2, 'plan','plan','plan',128,'{}','openai','USD',0.00001 FROM attempts
  `,
    [user.id, model],
  );
  const all = await report(headers, period.toString());
  expect(all.totals).toMatchObject({
    calls: 1001,
    settled: 0,
    pending: 1001,
    reservedUsd: "0.01001",
  });
  expect(all.recent).toHaveLength(25);
  expect(all.recent[0]).toMatchObject({ callId: "bulk-1001", status: "uncertain" });
});
