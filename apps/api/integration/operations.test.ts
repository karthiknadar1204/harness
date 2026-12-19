import { afterAll, beforeAll, expect, test } from "bun:test";
import { migrateAccounts } from "@repo/account-db/migrations";
import { reserveOperation, startAttempt } from "@repo/account-db/operations";
import { verification } from "@repo/account-db/schema";
import { operationKeySchema, receiptSchema } from "@repo/contracts/operations";
import { z } from "zod";
import { createApp } from "../src/app.ts";
import { listen } from "../src/listen.ts";
import { operationWrite } from "../src/services/operations.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";

const database = await createTestDatabase();
const { db } = database;
const { auth, signIn, login } = await testAccounts(db, "http://localhost:3000");
const app = createApp({ db, auth });
const path = "/api/test/model-preference";
app.route(
  path,
  operationWrite({
    auth,
    db,
    kind: "model-preference",
    schema: z.strictObject({ model: z.string().trim().min(1).max(128) }),
    async prepare({ userId, intent }) {
      return async (tx, operationId) => {
        const id = crypto.randomUUID();
        await tx.insert(verification).values({
          id,
          identifier: `${userId}/${operationId}`,
          value: intent.model,
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
        });
        return id;
      };
    },
  }),
);

const server = listen(app, 0);
const base = server.url.origin;
const write = `${base}${path}`;
const operations = `${base}/api/operations`;

beforeAll(() => migrateAccounts(db));
afterAll(async () => {
  await server.stop(true);
  await database.close();
});

function post(headers: Headers, key: string, intent: object) {
  const request = new Headers(headers);
  request.set("content-type", "application/json");
  request.set("idempotency-key", key);
  return fetch(write, { method: "POST", headers: request, body: JSON.stringify(intent) });
}

function bearer(token: string) {
  return new Headers({ authorization: `Bearer ${token}` });
}

test("readiness requires both operation tables", async () => {
  for (const table of ["operations", "operation_attempts"]) {
    await db.$client.query(`ALTER TABLE ${table} RENAME TO unavailable`);
    try {
      expect((await fetch(`${base}/ready`)).status).toBe(503);
    } finally {
      await db.$client.query(`ALTER TABLE unavailable RENAME TO ${table}`);
    }
  }
  expect((await fetch(`${base}/ready`)).status).toBe(200);
});

test("a new login replays a normalized preference exactly once and another account cannot read it", async () => {
  const owner = await signIn("owner");
  const key = crypto.randomUUID();
  const first = await post(bearer(owner.token), key, { model: " model-a " });
  expect(first.status).toBe(201);
  expect(first.headers.get("cache-control")).toBe("no-store");
  const receipt = receiptSchema.parse(await first.json());
  expect(receipt.status).toBe("succeeded");
  const url = `${operations}/${receipt.id}`;

  const logout = await fetch(`${base}/api/auth/sign-out`, {
    method: "POST",
    headers: bearer(owner.token),
  });
  expect(logout.status).toBe(200);
  expect((await fetch(url, { headers: owner.headers })).status).toBe(401);
  const session = await login(owner.user.id);
  expect(session.session.id).not.toBe(owner.session.id);
  const replay = await post(bearer(session.token), key, { model: "model-a" });
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(receipt);
  const read = await fetch(url, { headers: session.headers });
  expect(read.status).toBe(200);
  expect(read.headers.get("cache-control")).toBe("no-store");
  expect(await read.json()).toEqual(receipt);

  const changed = await post(session.headers, key, { model: "model-b" });
  expect(changed.status).toBe(409);
  expect(await changed.json()).toEqual({ error: "idempotency_conflict" });
  const records = await db.$client.query(
    "SELECT id, value FROM verification WHERE identifier = $1",
    [`${owner.user.id}/${receipt.id}`],
  );
  expect(records.rows).toEqual([{ id: receipt.resultId, value: "model-a" }]);

  const stranger = await signIn("stranger");
  for (const id of [receipt.id, crypto.randomUUID(), "invalid"]) {
    const response = await fetch(`${operations}/${id}`, { headers: stranger.headers });
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "operation_not_found" });
  }
  const other = await post(stranger.headers, key, { model: "model-b" });
  expect(other.status).toBe(201);
  expect(receiptSchema.parse(await other.json()).id).not.toBe(receipt.id);
});

test("writes require a verified owner, valid key and normalized request body", async () => {
  expect((await fetch(`${operations}/invalid`)).status).toBe(401);
  expect((await fetch(operations, { method: "POST" })).status).toBe(404);
  expect((await fetch(write, { method: "POST" })).status).toBe(401);
  const user = await signIn("validation");
  const missing = await fetch(write, { method: "POST", headers: user.headers });
  expect(missing.status).toBe(400);
  expect(await missing.json()).toEqual({ error: "invalid_idempotency_key" });
  const intent = { model: "model-a" };
  const key = crypto.randomUUID();
  const foreign = new Headers(user.headers);
  foreign.set("origin", "https://foreign.example");
  expect((await post(foreign, key, intent)).status).toBe(403);
  expect((await post(user.headers, "wrong/key", intent)).status).toBe(400);
  expect((await post(user.headers, key, { ...intent, userId: "another" })).status).toBe(400);
  expect((await post(user.headers, key, { model: " " })).status).toBe(400);
  expect((await post(user.headers, key, { model: "a".repeat(17000) })).status).toBe(413);
  const headers = bearer(user.token);
  headers.set("idempotency-key", key);
  expect((await fetch(write, { method: "POST", headers, body: "{}" })).status).toBe(415);
  headers.set("content-type", "application/json");
  expect((await fetch(write, { method: "POST", headers, body: "{" })).status).toBe(400);
  expect((await post(user.headers, key, intent)).status).toBe(201);
});

test("expired receipts cannot be read or submitted as new work", async () => {
  const { headers } = await signIn("expired");
  const key = crypto.randomUUID();
  const intent = { model: "model-a" };
  const first = await post(headers, key, intent);
  const { id } = receiptSchema.parse(await first.json());
  await db.$client.query(
    "UPDATE operations SET finished_at = clock_timestamp() - interval '8 days' WHERE id = $1",
    [id],
  );
  expect((await fetch(`${operations}/${id}`, { headers })).status).toBe(404);
  const replay = await post(headers, key, intent);
  expect(replay.status).toBe(410);
  expect(await replay.json()).toEqual({ error: "idempotency_expired" });
});

test("the owner sees an expired lease as uncertain without receiving worker credentials", async () => {
  const { headers, user } = await signIn("worker");
  const operation = await reserveOperation(db, {
    userId: user.id,
    kind: "model-call",
    key: operationKeySchema.parse(crypto.randomUUID()),
    intent: { model: "model-a" },
  });
  if (operation.kind !== "created") throw new Error("Expected a new operation.");
  const { id } = operation.receipt;
  const url = `${operations}/${id}`;
  expect(await (await fetch(url, { headers })).json()).toEqual(operation.receipt);
  await startAttempt(db, { userId: user.id, id }, 60_000);
  const running = { id, status: "running", attempt: 1, resultId: null };
  expect(await (await fetch(url, { headers })).json()).toEqual(running);
  await db.$client.query(
    "UPDATE operation_attempts SET lease_until = clock_timestamp() WHERE operation_id = $1",
    [id],
  );
  const result = await fetch(url, { headers });
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ ...running, status: "uncertain" });
});
