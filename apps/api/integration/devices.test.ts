import { afterAll, beforeAll, expect, test } from "bun:test";
import { migrateAccounts } from "@repo/account-db/migrations";
import { finishGeneration, reserveGeneration } from "@repo/account-db/usage";
import { cliClientId } from "@repo/contracts/account";
import { devicesSchema } from "@repo/contracts/devices";
import { generationRequestSchema, generationStatusSchema } from "@repo/contracts/generations";
import { bundledCatalogue } from "@repo/models/catalogue";
import { z } from "zod";
import { createApp } from "../src/app.ts";
import { listen } from "../src/listen.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";

const origin = "http://localhost:3000";
const database = await createTestDatabase();
const { db } = database;
const { auth, signIn, login } = await testAccounts(db, origin);
const server = listen(createApp({ auth, db }), 0);
const base = server.url.origin;
const devices = `${base}/v1/devices`;

beforeAll(() => migrateAccounts(db));
afterAll(async () => {
  await server.stop(true);
  await database.close();
});

async function list(headers: Headers) {
  const response = await fetch(devices, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  return devicesSchema.parse(await response.json()).devices;
}

async function revoke(headers: Headers, id: string) {
  const response = await fetch(`${devices}/${id}`, { method: "DELETE", headers });
  expect(response.headers.get("cache-control")).toContain("no-store");
  return response.status;
}

function post(url: string, body: object, headers: Headers) {
  const request = new Headers(headers);
  request.set("content-type", "application/json");
  return fetch(url, { method: "POST", headers: request, body: JSON.stringify(body) });
}

async function authorizeCli(browser: Headers) {
  const url = `${base}/api/auth/device`;
  const cli = new Headers({ "user-agent": "Mozilla/5.0 private machine" });
  const code = await post(`${url}/code`, { client_id: cliClientId }, cli);
  expect(code.status).toBe(200);
  const { user_code, device_code } = z
    .object({ user_code: z.string(), device_code: z.string() })
    .parse(await code.json());
  const claim = await fetch(`${url}?user_code=${user_code}`, { headers: browser });
  expect(claim.status).toBe(200);
  expect((await post(`${url}/approve`, { userCode: user_code }, browser)).status).toBe(200);
  const grant = await post(
    `${url}/token`,
    {
      client_id: cliClientId,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code,
    },
    cli,
  );
  expect(grant.status).toBe(200);
  const { access_token } = z.object({ access_token: z.string().min(1) }).parse(await grant.json());
  return { headers: new Headers({ authorization: `Bearer ${access_token}` }), token: access_token };
}

test("only active sessions of the viewer are visible without private session fields", async () => {
  const anonymous = await fetch(devices);
  expect(anonymous.status).toBe(401);
  expect(anonymous.headers.get("cache-control")).toContain("no-store");
  expect(await revoke(new Headers(), "unknown")).toBe(401);
  const owner = await signIn("device-owner");
  const stranger = await signIn("device-stranger");
  const expired = await login(owner.user.id);
  const older = await login(owner.user.id);
  await db.$client.query(
    "UPDATE session SET expires_at = (now() AT TIME ZONE 'UTC') - interval '1 minute' WHERE token = $1",
    [expired.token],
  );
  await db.$client.query("UPDATE session SET user_agent=$2, ip_address=$3 WHERE token=$1", [
    older.token,
    "unknown host private machine",
    "192.0.2.1",
  ]);
  const rows = await list(owner.headers);
  expect(rows).toHaveLength(2);
  const current = rows.find((row) => row.current);
  const other = rows.find((row) => !row.current);
  if (!current || !other) throw new Error("Expected one current and one older session");
  expect(current.kind).toBe("browser");
  expect(other.kind).toBe("other");
  for (const value of [
    owner.token,
    older.token,
    owner.user.id,
    owner.user.email,
    "private machine",
    "192.0.2.1",
  ]) {
    expect(JSON.stringify(rows)).not.toContain(value);
  }
  expect(await revoke(owner.headers, current.id)).toBe(409);
  expect(await revoke(owner.headers, expired.session.id)).toBe(404);
  expect(await revoke(stranger.headers, other.id)).toBe(404);
  expect(await revoke(owner.headers, "missing")).toBe(404);
  expect(await revoke(owner.headers, "%2F")).toBe(404);
  for (const source of [null, "https://untrusted.example", "null"]) {
    const headers = new Headers(owner.headers);
    if (source) headers.set("Origin", source);
    else headers.delete("Origin");
    expect(await revoke(headers, other.id)).toBe(403);
  }
  const crossSite = new Headers(owner.headers);
  crossSite.set("sec-fetch-site", "cross-site");
  expect(await revoke(crossSite, other.id)).toBe(403);
  expect((await list(older.headers)).find((row) => row.current)?.id).toBe(other.id);
  expect(await revoke(owner.headers, other.id)).toBe(204);
  expect((await fetch(devices, { headers: older.headers })).status).toBe(401);
  expect(await list(owner.headers)).toEqual([current]);
});

async function settledRequest(userId: string) {
  const model = bundledCatalogue().models.find((entry) => entry.id === "openai/gpt-5-mini");
  if (!model) throw new Error("Expected bundled model");
  const request = generationRequestSchema.parse({
    callId: crypto.randomUUID(),
    modelId: model.id,
    mode: "ask",
    purpose: "answer",
    messages: [{ role: "user", content: "Report changes" }],
    maxOutputTokens: 256,
    tools: false,
  });
  const reserved = await reserveGeneration(db, {
    userId,
    request,
    provider: "openai",
    pricing: model.pricing,
    reservedUsd: "0.01",
    requestsPerMinute: 10,
    leaseMs: 120000,
  });
  if (reserved.kind !== "created") throw new Error(reserved.kind);
  const settled = await finishGeneration(db, reserved.attempt, {
    status: "succeeded",
    provider: "openai",
    generationId: "gen_device",
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: "0.0001",
    },
  });
  expect(settled).toBe(true);
  return request;
}

test("revoking an approved CLI immediately blocks new calls and preserves account usage", async () => {
  const owner = await signIn("device-cli");
  const cli = await authorizeCli(owner.headers);
  const rows = await list(owner.headers);
  const target = rows.find((row) => !row.current);
  if (!target) throw new Error("Expected an approved device");
  expect(target.kind).toBe("cli");
  expect(JSON.stringify(rows)).not.toContain(cli.token);
  expect((await list(cli.headers)).find((row) => row.current)?.id).toBe(target.id);
  const request = await settledRequest(owner.user.id);
  const receipt = `${base}/v1/generations/${request.callId}`;
  const history = generationStatusSchema.parse(
    await (await fetch(receipt, { headers: cli.headers })).json(),
  );
  expect(history.usage?.inputTokens).toBe(10);
  const attempts = await Promise.all([
    revoke(owner.headers, target.id),
    revoke(owner.headers, target.id),
  ]);
  expect(attempts.sort()).toEqual([204, 404]);
  for (const path of ["/api/me", "/v1/devices", "/v1/usage", "/v1/usage/report"]) {
    expect((await fetch(base + path, { headers: cli.headers })).status).toBe(401);
  }
  const next = { ...request, callId: crypto.randomUUID() };
  expect((await post(`${base}/v1/generations`, next, cli.headers)).status).toBe(401);
  expect((await fetch(receipt, { headers: cli.headers })).status).toBe(401);
  expect(await (await fetch(receipt, { headers: owner.headers })).json()).toEqual(history);
  expect(
    (await fetch(`${base}/v1/generations/${next.callId}`, { headers: owner.headers })).status,
  ).toBe(404);
  expect(await list(owner.headers)).toEqual(rows.filter((row) => row.current));
});
