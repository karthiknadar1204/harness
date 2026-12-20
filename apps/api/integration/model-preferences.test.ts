import { afterAll, beforeAll, expect, test } from "bun:test";
import { migrateAccounts } from "@repo/account-db/migrations";
import { managedCatalogueSchema, modelIdSchema } from "@repo/contracts/models";
import { currentPreferenceSchema, preferenceReceiptSchema } from "@repo/contracts/preferences";
import type { ModelPolicy } from "@repo/models";
import { createApp } from "../src/app.ts";
import { listen } from "../src/listen.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";

const database = await createTestDatabase();
const { db } = database;
const { auth, signIn, login } = await testAccounts(db, "http://localhost:3000");
const mini = modelIdSchema.parse("openai/gpt-5-mini");
const sonnet = modelIdSchema.parse("anthropic/claude-sonnet-4.6");
const accounts = new Map<string, Map<typeof mini, ModelPolicy>>();
const server = listen(
  createApp({
    auth,
    db,
    models: { catalogue: "bundled", accounts, allowedModels: [mini, sonnet] },
  }),
  0,
);
const base = server.url.origin;
const url = `${base}/v1/model-preferences`;

beforeAll(() => migrateAccounts(db));
afterAll(async () => {
  await server.stop(true);
  await database.close();
});

async function post(headers: Headers, key: string, intent: object) {
  const request = new Headers(headers);
  request.set("content-type", "application/json");
  request.set("idempotency-key", key);
  const response = await fetch(url, {
    method: "POST",
    headers: request,
    body: JSON.stringify(intent),
  });
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return response;
}

async function current(headers: Headers) {
  const response = await fetch(url, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return currentPreferenceSchema.parse(await response.json());
}

async function save(headers: Headers, key: string, modelId: string) {
  const response = await post(headers, key, { modelId });
  expect(response.status).toBe(201);
  return preferenceReceiptSchema.parse(await response.json());
}

test("readiness requires the preference migration", async () => {
  await db.$client.query("ALTER TABLE model_preferences RENAME TO unavailable");
  try {
    expect((await fetch(`${base}/ready`)).status).toBe(503);
  } finally {
    await db.$client.query("ALTER TABLE unavailable RENAME TO model_preferences");
  }
  expect((await fetch(`${base}/ready`)).status).toBe(200);
});

test("a revoked token cannot read or replay a preference, and a new login can do both", async () => {
  const owner = await signIn("preference-owner");
  const headers = new Headers({ authorization: `Bearer ${owner.token}` });
  const key = crypto.randomUUID();
  expect(await current(headers)).toEqual({ preference: null });
  const receipt = await save(headers, key, mini);
  expect(receipt.resultId).toBe("1");
  const logout = await fetch(`${base}/api/auth/sign-out`, { method: "POST", headers });
  expect(logout.status).toBe(200);
  for (const credentials of [new Headers(), headers]) {
    const read = await fetch(url, { headers: credentials });
    expect(read.status).toBe(401);
    expect(read.headers.get("cache-control")).toBe("private, no-store");
    expect((await post(credentials, key, { modelId: mini })).status).toBe(401);
  }
  const session = await login(owner.user.id);
  const replay = await post(session.headers, key, { modelId: mini });
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(receipt);
  expect(await current(session.headers)).toEqual({ preference: { modelId: mini, revision: 1 } });
});

test("an expired bearer cannot read, replay or change the account preference", async () => {
  const owner = await signIn("preference-expired-session");
  const headers = new Headers({ authorization: `Bearer ${owner.token}` });
  const key = crypto.randomUUID();
  const receipt = await save(headers, key, mini);
  const expired = await db.$client.query(
    "UPDATE session SET expires_at = (now() AT TIME ZONE 'UTC') - interval '1 day' WHERE id = $1",
    [owner.session.id],
  );
  expect(expired.rowCount).toBe(1);
  const read = await fetch(url, { headers });
  expect(read.status).toBe(401);
  expect(read.headers.get("cache-control")).toBe("private, no-store");
  expect((await post(headers, key, { modelId: mini })).status).toBe(401);
  expect((await post(headers, crypto.randomUUID(), { modelId: sonnet })).status).toBe(401);

  const session = await login(owner.user.id);
  expect(await current(session.headers)).toEqual({ preference: { modelId: mini, revision: 1 } });
  const operations = await db.$client.query(
    "SELECT id FROM operations WHERE user_id = $1 AND kind = 'model-preference'",
    [owner.user.id],
  );
  expect(operations.rows).toEqual([{ id: receipt.id }]);
});

test("account identity comes from the session and scopes both preferences and keys", async () => {
  const owner = await signIn("preference-first");
  const other = await signIn("preference-second");
  const key = crypto.randomUUID();
  const first = await save(owner.headers, key, mini);
  const headers = other.headers;
  const read = await fetch(`${url}?userId=${owner.user.id}`, { headers });
  expect(read.status).toBe(200);
  expect(await read.json()).toEqual({ preference: null });
  expect((await fetch(`${base}/api/operations/${first.id}`, { headers })).status).toBe(404);
  const forged = await post(headers, key, { userId: owner.user.id, modelId: sonnet });
  expect(forged.status).toBe(400);
  const second = await save(headers, key, sonnet);
  expect(second.id).not.toBe(first.id);
  expect(await current(headers)).toEqual({ preference: { modelId: sonnet, revision: 1 } });
  expect(await current(owner.headers)).toEqual({ preference: { modelId: mini, revision: 1 } });
});

test("invalid requests neither set a preference nor consume an operation key", async () => {
  const { headers } = await signIn("preference-validation");
  const key = crypto.randomUUID();
  const foreign = new Headers(headers);
  foreign.set("origin", "https://other.example");
  expect((await post(foreign, key, { modelId: mini })).status).toBe(403);
  const missing = await fetch(url, { method: "POST", headers });
  expect(missing.status).toBe(400);
  expect(await missing.json()).toEqual({ error: "invalid_idempotency_key" });
  expect((await post(headers, "invalid/key", { modelId: mini })).status).toBe(400);
  for (const input of [
    {},
    { modelId: "missing-provider" },
    { modelId: "openai/gpt-batch" },
    { modelId: mini, revision: 42 },
  ]) {
    expect((await post(headers, key, input)).status).toBe(400);
  }
  expect((await post(headers, key, { modelId: "unknown/missing" })).status).toBe(422);
  expect((await post(headers, key, { modelId: "google/gemini-2.5-flash" })).status).toBe(403);
  expect(await current(headers)).toEqual({ preference: null });
  expect((await save(headers, key, mini)).resultId).toBe("1");
});

test("new requests check live policy while replays and conflicts retain their original meaning", async () => {
  const { user, headers } = await signIn("preference-policy");
  const policy: ModelPolicy = {
    allowedModels: null,
    adapter: "supported",
    access: "granted",
    compatibility: "unknown",
    spend: "within-limit",
  };
  const policies = new Map<typeof mini, ModelPolicy>([[mini, policy]]);
  accounts.set(user.id, policies);
  const key = crypto.randomUUID();
  const first = await save(headers, key, mini);
  const listing = await fetch(`${base}/v1/models`, { headers });
  const { availability } = managedCatalogueSchema.parse(await listing.json());
  expect(availability.get(mini)?.ask.status).toBe("available");
  policies.set(mini, { ...policy, allowedModels: [sonnet] });
  const next = crypto.randomUUID();
  expect((await post(headers, next, { modelId: mini })).status).toBe(403);
  const replay = await post(headers, key, { modelId: mini });
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(first);
  expect((await post(headers, key, { modelId: "unknown/missing" })).status).toBe(409);
  policies.set(mini, { ...policy, adapter: "unsupported" });
  expect((await post(headers, next, { modelId: mini })).status).toBe(422);
  expect(await current(headers)).toEqual({ preference: { modelId: mini, revision: 1 } });
  expect((await save(headers, next, sonnet)).resultId).toBe("2");
});

test("concurrent retries share one receipt and an old replay never restores an older model", async () => {
  const owner = await signIn("preference-replay");
  const session = await login(owner.user.id);
  const key = crypto.randomUUID();
  const results = await Promise.all(
    [owner, session, owner, session].map(({ headers }) => post(headers, key, { modelId: mini })),
  );
  expect(results.map((response) => response.status).sort()).toEqual([200, 200, 200, 201]);
  const receipts = await Promise.all(results.map((response) => response.json()));
  const first = preferenceReceiptSchema.parse(receipts[0]);
  expect(first.resultId).toBe("1");
  for (const receipt of receipts) expect(receipt).toEqual(first);
  expect((await post(owner.headers, key, { modelId: sonnet })).status).toBe(409);
  expect((await save(session.headers, crypto.randomUUID(), sonnet)).resultId).toBe("2");
  const replay = await post(owner.headers, key, { modelId: mini });
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(first);
  expect(await current(owner.headers)).toEqual({ preference: { modelId: sonnet, revision: 2 } });
});

test("two sessions racing different models under one key commit only the winner", async () => {
  const owner = await signIn("preference-conflict");
  const session = await login(owner.user.id);
  const key = crypto.randomUUID();
  const [left, right] = await Promise.all([
    post(owner.headers, key, { modelId: mini }),
    post(session.headers, key, { modelId: sonnet }),
  ]);
  expect([left.status, right.status].sort()).toEqual([201, 409]);
  const winner = left.status === 201 ? mini : sonnet;
  const rejected = left.status === 409 ? left : right;
  expect(await rejected.json()).toEqual({ error: "idempotency_conflict" });
  expect(await current(owner.headers)).toEqual({ preference: { modelId: winner, revision: 1 } });
});

test("concurrent distinct keys allocate consecutive revisions for the same account", async () => {
  const owner = await signIn("preference-concurrent");
  const session = await login(owner.user.id);
  const writes = await Promise.all(
    [mini, sonnet, mini, sonnet, mini, sonnet].map(async (modelId, i) => {
      const headers = i % 2 === 0 ? owner.headers : session.headers;
      const receipt = await save(headers, crypto.randomUUID(), modelId);
      return { modelId, revision: Number(receipt.resultId) };
    }),
  );
  writes.sort((a, b) => a.revision - b.revision);
  expect(writes.map((write) => write.revision)).toEqual([1, 2, 3, 4, 5, 6]);
  const latest = writes.at(-1);
  if (!latest) throw new Error("Expected at least one committed preference.");
  expect(await current(owner.headers)).toEqual({ preference: latest });
});

test("an expired key cannot change the stored preference", async () => {
  const { headers } = await signIn("preference-expired");
  const key = crypto.randomUUID();
  const receipt = await save(headers, key, mini);
  await db.$client.query(
    "UPDATE operations SET finished_at = clock_timestamp() - interval '8 days' WHERE id = $1",
    [receipt.id],
  );
  expect((await fetch(`${base}/api/operations/${receipt.id}`, { headers })).status).toBe(404);
  expect((await post(headers, key, { modelId: mini })).status).toBe(410);
  expect((await post(headers, key, { modelId: sonnet })).status).toBe(410);
  expect(await current(headers)).toEqual({ preference: { modelId: mini, revision: 1 } });
});

test("database failure while recording the receipt rolls back the model and revision", async () => {
  const { user, headers } = await signIn("preference-rollback");
  await save(headers, crypto.randomUUID(), mini);
  const key = "test-database-rollback";
  await db.$client.query(`
    ALTER TABLE operations ADD CONSTRAINT reject_preference_receipt
    CHECK (key <> 'test-database-rollback' OR result_id IS NULL)
  `);
  try {
    const response = await post(headers, key, { modelId: sonnet });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal_error" });
  } finally {
    await db.$client.query("ALTER TABLE operations DROP CONSTRAINT reject_preference_receipt");
  }
  const operations = await db.$client.query(
    "SELECT id FROM operations WHERE user_id = $1 AND key = $2",
    [user.id, key],
  );
  expect(operations.rowCount).toBe(0);
  expect(await current(headers)).toEqual({ preference: { modelId: mini, revision: 1 } });
  expect((await save(headers, key, sonnet)).resultId).toBe("2");
  expect(await current(headers)).toEqual({ preference: { modelId: sonnet, revision: 2 } });
});
