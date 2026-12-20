import { afterAll, beforeAll, expect, test } from "bun:test";
import { migrateAccounts } from "@repo/account-db/migrations";
import { finishGeneration, reserveGeneration } from "@repo/account-db/usage";
import { generationRequestSchema, generationStatusSchema } from "@repo/contracts/generations";
import { fingerprint } from "@repo/contracts/operations";
import { bundledCatalogue } from "@repo/models/catalogue";
import { createApp } from "../src/app.ts";
import { generationOptions, parseEnvironment } from "../src/env.ts";
import { listen } from "../src/listen.ts";
import { generationStatusRoutes } from "../src/routes/generation-status.ts";
import { generationStreams } from "../src/services/live-generations.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";

const database = await createTestDatabase();
const { db } = database;
const { auth, signIn, login } = await testAccounts(db, "http://localhost:3000");
const server = listen(createApp({ auth, db }), 0);
const base = server.url.origin;
const url = `${base}/v1/generations`;
const request = generationRequestSchema.parse({
  callId: crypto.randomUUID(),
  modelId: "openai/gpt-5-mini",
  mode: "ask",
  purpose: "answer",
  messages: [{ role: "user", content: "Synthetic bounded prompt." }],
  maxOutputTokens: 256,
  tools: false,
});

beforeAll(() => migrateAccounts(db));
afterAll(async () => {
  await server.stop(true);
  await database.close();
});

async function post(headers: Headers, value: unknown, destination = url) {
  const credentials = new Headers(headers);
  credentials.set("content-type", "application/json");
  const response = await fetch(destination, {
    method: "POST",
    headers: credentials,
    body: JSON.stringify(value),
  });
  expect(response.headers.get("cache-control")).toContain("no-store");
  return response;
}

test("generation routes require a live session even before checking spend configuration", async () => {
  for (const suffix of ["/generations/not-found", "/generations/not-found/stream", "/usage"]) {
    const response = await fetch(`${base}/v1${suffix}`);
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toContain("no-store");
  }
  expect((await post(new Headers(), request)).status).toBe(401);
  const owner = await signIn("managed-auth");
  const headers = new Headers({ authorization: `Bearer ${owner.token}` });
  expect((await post(headers, request)).status).toBe(503);
  expect((await fetch(`${base}/api/auth/sign-out`, { method: "POST", headers })).status).toBe(200);
  expect((await post(headers, request)).status).toBe(401);
});

test("invalid, cross-origin and unconfigured requests never claim an operation", async () => {
  const owner = await signIn("managed-disabled");
  const headers = owner.headers;
  const cross = new Headers(headers);
  cross.set("origin", "https://untrusted.invalid");
  expect((await post(cross, request)).status).toBe(403);
  expect(
    (await fetch(`${url}/${request.callId}`, { method: "DELETE", headers: cross })).status,
  ).toBe(403);
  const mismatched = new Headers(headers);
  mismatched.set("Idempotency-Key", "another-key");
  expect((await post(mismatched, request)).status).toBe(400);
  for (const input of [
    { ...request, modelId: "bad" },
    { ...request, maxOutputTokens: 0 },
    { ...request, userId: owner.user.id },
    { ...request, messages: [] },
  ]) {
    expect((await post(headers, input)).status).toBe(400);
  }
  expect(
    (
      await post(headers, {
        ...request,
        messages: [{ role: "user", content: "x".repeat(512 * 1024) }],
      })
    ).status,
  ).toBe(413);
  expect((await post(headers, request)).status).toBe(503);
  const operations = await db.$client.query("SELECT id FROM operations WHERE user_id=$1", [
    owner.user.id,
  ]);
  expect(operations.rows).toHaveLength(0);
});

async function reserve(userId: string) {
  const model = bundledCatalogue().models.find((model) => model.id === request.modelId);
  if (!model) throw new Error("Missing billing model");
  const reserved = await reserveGeneration(db, {
    userId,
    request,
    provider: "openai",
    pricing: model.pricing,
    reservedUsd: "0.01",
    dailyLimitUsd: "0.05",
    requestsPerMinute: 10,
    leaseMs: 120000,
  });
  if (reserved.kind !== "created") throw new Error(reserved.kind);
  return reserved;
}

test("historical retries survive session changes without authorizing a duplicate dispatch", async () => {
  const owner = await signIn("managed-history");
  const other = await signIn("managed-other");
  const reserved = await reserve(owner.user.id);
  expect(
    await finishGeneration(db, reserved.attempt, {
      status: "succeeded",
      provider: "openai",
      generationId: "gen_history",
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: "0.0001",
      },
    }),
  ).toBe(true);
  const { headers } = await login(owner.user.id);
  const ref = `${url}/${request.callId}`;
  for (const suffix of ["", "/stream"]) {
    expect((await fetch(ref + suffix, { headers: other.headers })).status).toBe(404);
    const conflict = new Headers(headers);
    conflict.set("x-request-digest", fingerprint("different"));
    expect((await fetch(ref + suffix, { headers: conflict })).status).toBe(409);
  }
  expect((await fetch(ref, { method: "DELETE", headers: other.headers })).status).toBe(404);
  expect(await (await fetch(`${base}/v1/usage`, { headers: other.headers })).json()).toEqual({
    generations: [],
  });
  headers.set("x-request-digest", fingerprint(request));
  const current = generationStatusSchema.parse(await (await fetch(ref, { headers })).json());
  expect(current.status).toBe("succeeded");
  expect(current.usage?.costUsd).not.toBeNull();
  expect(await (await fetch(`${ref}/stream`, { headers })).json()).toEqual(current);
  expect(await (await fetch(ref, { method: "DELETE", headers })).json()).toEqual(current);
  expect(await (await fetch(`${base}/v1/usage`, { headers })).json()).toEqual({
    generations: [current],
  });
  const retry = await post(headers, request);
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual(current);
  expect((await post(headers, { ...request, purpose: "plan" })).status).toBe(409);
  const operations = await db.$client.query("SELECT attempt FROM operations WHERE user_id=$1", [
    owner.user.id,
  ]);
  expect(operations.rows).toEqual([{ attempt: 1 }]);
});

test("managed usage requires a key and validates an optional operator budget and request rate", async () => {
  const settings = {
    DATABASE_URL: "postgres://localhost/harness",
    BETTER_AUTH_URL: "http://localhost:3000",
    BETTER_AUTH_SECRET: crypto.randomUUID(),
    GITHUB_CLIENT_ID: "harness",
    GITHUB_CLIENT_SECRET: crypto.randomUUID(),
  };
  const key = { AI_GATEWAY_API_KEY: crypto.randomUUID() };
  const budget = { HARNESS_DAILY_LIMIT_USD: "0.000000001" };
  expect(generationOptions(parseEnvironment({ ...settings, ...key }))).toEqual({
    apiKey: key.AI_GATEWAY_API_KEY,
    dailyLimitUsd: undefined,
    requestsPerMinute: 10,
  });
  expect(generationOptions(parseEnvironment({ ...settings, ...budget }))).toBeNull();
  for (const invalid of [
    { HARNESS_DAILY_LIMIT_USD: "0" },
    { HARNESS_DAILY_LIMIT_USD: "0.05xyz" },
    { HARNESS_REQUESTS_PER_MINUTE: "0" },
  ]) {
    expect(() => parseEnvironment({ ...settings, ...invalid })).toThrow("HARNESS_");
  }
  const generation = generationOptions(parseEnvironment({ ...settings, ...key, ...budget }));
  const owner = await signIn("managed-limits");
  for (const allowedModels of [[], null]) {
    const models = { catalogue: "bundled" as const, accounts: new Map(), allowedModels };
    const app = listen(createApp({ auth, db, generation, models }), 0);
    try {
      const endpoint = new URL("/v1/generations", app.url).href;
      const response = await post(owner.headers, request, endpoint);
      expect(response.status).toBe(allowedModels ? 403 : 429);
      expect(await response.json()).toEqual({ error: allowedModels ? "denied" : "limit" });
      expect(
        (await post(owner.headers, { ...request, modelId: "openai/gpt-5" }, endpoint)).status,
      ).toBe(403);
    } finally {
      await app.stop(true);
    }
  }
  expect(await (await fetch(`${base}/v1/usage`, { headers: owner.headers })).json()).toEqual({
    generations: [],
  });
});

test("dropping an SSE connection preserves the attempt, replay cursor and cancellation ownership", async () => {
  const owner = await signIn("managed-sse");
  const other = await signIn("managed-sse-other");
  const { attempt } = await reserve(owner.user.id);
  const streams = generationStreams();
  using slot = streams.slot();
  if (!slot) throw new Error("No capacity");
  const channel = slot.create(owner.user.id, request.callId);
  const routes = generationStatusRoutes(auth, db, streams, null);
  const app = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: routes.fetch });
  try {
    const ref = new URL(`/generations/${request.callId}`, app.url).href;
    const endpoint = `${ref}/stream`;
    const headers = new Headers(owner.headers);
    headers.set("X-Request-Digest", fingerprint(request));
    const first = await fetch(endpoint, { headers });
    expect(first.headers.get("content-type")).toBe("text/event-stream");
    expect(first.headers.get("cache-control")).toContain("no-store");
    expect(first.headers.get("cache-control")).toContain("no-transform");
    if (!first.body) throw new Error("No stream body");
    const reader = first.body.getReader();
    const start = new TextDecoder().decode((await reader.read()).value);
    expect(start).toContain('"type":"start"');
    expect(start).toContain("id: 1\n\n");
    await reader.cancel();
    expect((await fetch(ref, { method: "DELETE", headers: other.headers })).status).toBe(404);
    const conflict = new Headers(headers);
    conflict.set("X-Request-Digest", fingerprint("wrong"));
    expect((await fetch(ref, { method: "DELETE", headers: conflict })).status).toBe(409);
    expect(channel.signal.aborted).toBe(false);
    for (const id of ["-1", "2"]) {
      headers.set("Last-Event-ID", id);
      expect((await fetch(endpoint, { headers })).status).toBe(400);
    }
    channel.emit({ type: "text", text: "hello\nthere" });
    headers.set("Last-Event-ID", "1");
    const retry = await fetch(endpoint, { headers });
    expect(retry.headers.get("cache-control")).toContain("no-transform");
    const stopped = new Promise<void>((resolve) =>
      channel.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    const cancellation = fetch(ref, { method: "DELETE", headers });
    await stopped;
    expect(
      await finishGeneration(db, attempt, {
        status: "cancelled",
        provider: "openai",
        generationId: null,
        usage: null,
      }),
    ).toBe(true);
    channel.emit({ type: "error", code: "cancelled" });
    const body = await retry.text();
    expect(body).not.toContain("id: 1\n");
    expect(body).toContain("hello\\nthere");
    expect(body.match(/^id: \d+/gm)).toEqual(["id: 2", "id: 3"]);
    expect(body).toContain('"code":"cancelled"');
    const status = generationStatusSchema.parse(await (await cancellation).json());
    expect(status.status).toBe("cancelled");
    headers.set("Last-Event-ID", "3");
    expect(await (await fetch(endpoint, { headers })).json()).toEqual(status);
    expect(() => channel.emit({ type: "text", text: "unexpected" })).toThrow("finished");
  } finally {
    await app.stop(true);
  }
});
