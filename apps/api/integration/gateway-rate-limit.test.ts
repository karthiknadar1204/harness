import { afterAll, beforeAll, expect, test } from "bun:test";
import { createGateway } from "@ai-sdk/gateway";
import { migrateAccounts } from "@repo/account-db/migrations";
import { listUsage, reserveGeneration } from "@repo/account-db/usage";
import { generationRequestSchema } from "@repo/contracts/generations";
import { bundledCatalogue } from "@repo/models/catalogue";
import { managedProvider } from "@repo/models/provider";
import { Hono } from "hono";
import { generationStatusRoutes } from "../src/routes/generation-status.ts";
import { managedModel, managedProvider as provider } from "../src/services/gateway.ts";
import { type GenerationChannel, generationStreams } from "../src/services/live-generations.ts";
import { dispatch } from "../src/services/settlement.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";

const database = await createTestDatabase();
const { db } = database;
const { auth, signIn } = await testAccounts(db, "http://localhost:3000");
const streams = generationStreams();
const app = new Hono().route("/v1", generationStatusRoutes(auth, db, streams, null));
const api = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });

beforeAll(() => migrateAccounts(db));
afterAll(async () => {
  await api.stop(true);
  await database.close();
});

async function run(
  serve: (
    request: Request,
    count: number,
    stream: GenerationChannel,
  ) => Response | Promise<Response>,
) {
  const owner = await signIn(crypto.randomUUID());
  const userId = owner.user.id;
  const model = bundledCatalogue().models.find((entry) => entry.id === managedModel);
  if (!model) throw new Error("Missing billing model");
  const request = generationRequestSchema.parse({
    callId: crypto.randomUUID(),
    modelId: managedModel,
    mode: "ask",
    purpose: "answer",
    messages: [{ role: "user", content: "Echo" }],
    maxOutputTokens: 256,
    tools: false,
  });
  const reservation = {
    userId,
    request,
    provider,
    pricing: model.pricing,
    reservedUsd: "0.01",
    requestsPerMinute: 1,
    leaseMs: 120_000,
  };
  const reserved = await reserveGeneration(db, reservation);
  if (reserved.kind !== "created") throw new Error(reserved.kind);
  using slot = streams.slot();
  if (!slot) throw new Error("No capacity");
  const stream = slot.create(userId, request.callId);
  const arrivals: number[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(input) {
      return serve(input, arrivals.push(Date.now()), stream);
    },
  });
  try {
    const gateway = createGateway({ apiKey: crypto.randomUUID(), baseURL: upstream.url.origin });
    const pending = dispatch({ db, gateway, request, attempt: reserved.attempt, stream });
    const replay = await reserveGeneration(db, reservation);
    expect(replay.kind).toBe("replay");
    await pending;
    const client = managedProvider(api.url.origin, owner.token);
    const replayed = client.reattach(request.callId, 0, AbortSignal.timeout(2_000));
    const events = await Array.fromAsync(replayed);
    const usage = await listUsage(db, userId);
    expect(usage).toHaveLength(1);
    const [status] = usage;
    if (!status) throw new Error("Missing generation");
    expect(await reserveGeneration(db, reservation)).toEqual({ kind: "replay", status });
    return { events, status, arrivals };
  } finally {
    await upstream.stop(true);
  }
}

function limited(headers: Record<string, string>, generationId?: string) {
  const error = { type: "rate_limit_exceeded", message: "Rate limit reached" };
  return Response.json({ error, generationId }, { status: 429, headers });
}

async function echo(request: Request, interrupted: boolean) {
  const parts = [
    { type: "text-start", id: "1" },
    { type: "text-delta", id: "1", delta: await request.text() },
    { type: "text-end", id: "1" },
    interrupted
      ? { type: "error", error: { statusCode: 429 } }
      : {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
          providerMetadata: { gateway: { cost: "0.0001" } },
        },
  ];
  const data = parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join("");
  return new Response(data, {
    headers: {
      "content-type": "text/event-stream",
      "x-generation-id": `gen_${crypto.randomUUID()}`,
    },
  });
}

test("Gateway retries a rate-limited request after the specified delay under a single reservation", async () => {
  const { events, status, arrivals } = await run((request, count) =>
    count === 1 ? limited({ "retry-after": "1" }) : echo(request, false),
  );
  expect(arrivals).toHaveLength(2);
  expect(Number(arrivals[1]) - Number(arrivals[0])).toBeGreaterThanOrEqual(1_000);
  expect(events.map((event) => event.type)).toEqual(["start", "provider", "text", "finish"]);
  expect(events[2]).toMatchObject({ text: expect.stringContaining("Echo") });
  expect(status).toMatchObject({ status: "succeeded", usage: { costUsd: "0.0001" } });
});

test("exhausted retries report the provider limit and settle once at zero cost", async () => {
  const { arrivals, events, status } = await run(() => limited({ "retry-after": "0" }));
  expect(arrivals).toHaveLength(4);
  expect(events.at(-1)).toMatchObject({ code: "provider_rate_limit" });
  expect(status).toMatchObject({ status: "failed", usage: { costUsd: "0" } });
});

test("without Retry-After the Gateway backs off and stops on a different rejection", async () => {
  const { arrivals, events } = await run((_, count) =>
    count === 1 ? limited({}) : new Response(null, { status: 403 }),
  );
  expect(arrivals).toHaveLength(2);
  expect(Number(arrivals[1]) - Number(arrivals[0])).toBeGreaterThanOrEqual(3_000);
  expect(events.at(-1)).toMatchObject({ code: "denied" });
});

test("a provider wait beyond the retry window is never shortened", async () => {
  const later = new Date(Date.now() + 120_000).toUTCString();
  const { arrivals, events } = await run(() => limited({ "retry-after": later }));
  expect(arrivals).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({ code: "provider_rate_limit" });
});

test("cancelling during the backoff stops further requests and releases the hold", async () => {
  const { arrivals, status, events } = await run((_, count, stream) => {
    if (count === 1) setTimeout(() => stream.cancel(), 100);
    return limited({ "retry-after": "60" });
  });
  expect(arrivals).toHaveLength(1);
  expect(status).toMatchObject({ status: "cancelled", usage: { costUsd: "0" } });
  expect(events.at(-1)).toMatchObject({ code: "cancelled" });
}, 3_000);

test("a provider generation ID on a rejection prevents retry and preserves reconciliation", async () => {
  for (const source of ["body", "header"]) {
    const id = `gen_${crypto.randomUUID()}`;
    const { arrivals, status } = await run(() =>
      source === "body"
        ? limited({ "retry-after": "0" }, id)
        : limited({ "retry-after": "0", "x-generation-id": id }),
    );
    expect(arrivals).toHaveLength(1);
    expect(status).toMatchObject({ generationId: id, usage: null });
  }
});

test("a server failure and a rate limit after output are never resubmitted", async () => {
  const failed = await run(() => new Response(null, { status: 503 }));
  expect(failed.arrivals).toHaveLength(1);
  expect(failed.status.status).toBe("uncertain");
  const partial = await run((request) => echo(request, true));
  expect(partial.arrivals).toHaveLength(1);
  expect(partial.events.map((event) => event.type)).toContain("text");
  expect(partial.status.status).toBe("uncertain");
});
