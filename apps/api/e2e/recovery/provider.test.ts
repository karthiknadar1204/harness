import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { migrateAccounts } from "@repo/account-db/migrations";
import { getGeneration, listUsage, settleCharge } from "@repo/account-db/usage";
import {
  type GenerationRequest,
  type GenerationStatus,
  generationRequestSchema,
} from "@repo/contracts/generations";
import { createApp } from "../../src/app.ts";
import { listen } from "../../src/listen.ts";
import { testAccounts } from "../../testing/accounts.ts";
import { createTestDatabase } from "../../testing/database.ts";

const endpoint = process.env.HARNESS_TEST_LOCAL_URL;
const modelId = process.env.HARNESS_TEST_LOCAL_MODEL;
if (!endpoint || !modelId)
  throw new Error("Set HARNESS_TEST_LOCAL_URL and HARNESS_TEST_LOCAL_MODEL.");
const database = await createTestDatabase();
const { db } = database;
const { auth, signIn, login } = await testAccounts(db, "http://localhost:3000");
const server = listen(createApp({ auth, db }), 0);
const url = new URL("/v1/generations", server.url).href;
beforeAll(() => migrateAccounts(db));
afterAll(async () => {
  await server.stop(true);
  await database.close();
});

async function interruptWorker(boundary: string, userId: string, request: GenerationRequest) {
  const connection = db.$client.options.connectionString;
  const worker = Bun.spawn(
    [process.execPath, "--no-env-file", join(import.meta.dir, "worker.ts"), boundary],
    {
      env: { PATH: process.env.PATH },
      stdin: Buffer.from(JSON.stringify({ connection, endpoint, userId, request })),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 25000,
    },
  );
  const [, output, error] = await Promise.all([
    worker.exited,
    new Response(worker.stdout).text(),
    new Response(worker.stderr).text(),
  ]);
  expect(error).toBe("");
  expect(output).toBe(boundary);
  expect(worker.signalCode).toBe("SIGKILL");
}

async function retrySettlement(userId: string, status: GenerationStatus, committed: boolean) {
  const { usage, generationId, provider, callId } = status;
  if (!usage || !generationId) throw new Error("Missing provider receipt.");
  expect(usage.inputTokens).toBeGreaterThan(0);
  expect(usage.outputTokens).toBeGreaterThan(0);
  expect(usage.costUsd).toBe(committed ? "0" : null);
  const receipt = {
    userId,
    callId,
    provider,
    chargeId: generationId,
    source: "local",
    usage: { ...usage, costUsd: "0" },
  };
  const settled = await Promise.all([settleCharge(db, receipt), settleCharge(db, receipt)]);
  expect(settled.sort()).toEqual(["duplicate", committed ? "duplicate" : "settled"]);
  expect(await listUsage(db, userId)).toEqual([
    { ...status, usage: receipt.usage, updatedAt: expect.any(Number) },
  ]);
}

async function replay(headers: Headers, request: GenerationRequest) {
  const auth = new Headers(headers);
  auth.set("content-type", "application/json");
  const response = await fetch(url, {
    method: "POST",
    headers: auth,
    body: JSON.stringify(request),
  });
  expect(response.status).toBe(200);
  return response.json();
}

for (const boundary of [
  "before-claim",
  "during-claim",
  "before-dispatch",
  "response-headers",
  "before-text",
  "first-text",
  "provider-finished",
  "during-completion",
  "before-settlement",
  "during-settlement",
  "settled",
]) {
  test(`SIGKILL at ${boundary} preserves only committed provider work across sessions`, async () => {
    const owner = await signIn(boundary);
    const userId = owner.user.id;
    const request = generationRequestSchema.parse({
      callId: crypto.randomUUID(),
      modelId,
      mode: "ask",
      purpose: "answer",
      tools: false,
      messages: [{ role: "user", content: "Reply with just the word OK." }],
      maxOutputTokens: 32,
    });
    await interruptWorker(boundary, userId, request);
    const ref = { userId, callId: request.callId };
    const status = await getGeneration(db, ref);
    if (boundary === "before-claim" || boundary === "during-claim") {
      expect(status).toBeNull();
      expect(
        (await db.$client.query("SELECT 1 FROM operations WHERE user_id=$1", [userId])).rowCount,
      ).toBe(0);
      return;
    }
    if (!status) throw new Error("Lost reservation.");
    const completed = ["before-settlement", "during-settlement", "settled"].includes(boundary);
    if (boundary === "before-dispatch" || boundary === "response-headers")
      expect(status.generationId).toBeNull();
    else expect(status.generationId).toBeTruthy();
    if (completed) {
      expect(status.status).toBe("succeeded");
      await retrySettlement(userId, status, boundary === "settled");
    } else {
      expect(status).toMatchObject({ status: "running", usage: null });
      await db.$client.query(
        "UPDATE operation_attempts SET lease_until=clock_timestamp() WHERE operation_id IN (SELECT id FROM operations WHERE user_id=$1)",
        [userId],
      );
      expect(await getGeneration(db, ref)).toMatchObject({ status: "uncertain", usage: null });
    }

    const session = await login(userId);
    const other = await signIn(`other-${boundary}`);
    const current = await getGeneration(db, ref);
    const attempts = await Promise.all([
      replay(owner.headers, request),
      replay(session.headers, request),
    ]);
    expect(attempts).toEqual([current, current]);
    const denied = await fetch(`${url}/${request.callId}`, { headers: other.headers });
    expect(denied.status).toBe(404);
    const rows = await db.$client.query(
      `SELECT o.attempt, a.outcome, c.charge_id, c.usage, g.charged_usd FROM operations o
       JOIN operation_attempts a ON a.operation_id=o.id
       JOIN generations g ON g.operation_id=o.id
       LEFT JOIN generation_charges c ON c.operation_id=o.id WHERE o.user_id=$1`,
      [userId],
    );
    expect(rows.rows).toEqual([
      {
        attempt: 1,
        outcome: completed ? "succeeded" : null,
        charge_id: completed ? status.generationId : null,
        usage: current?.usage,
        charged_usd: completed ? "0" : null,
      },
    ]);
  }, 30000);
}
