import { afterAll, beforeAll, expect, test } from "bun:test";
import { migrateAccounts } from "@repo/account-db/migrations";
import { cliClientId } from "@repo/contracts/account";
import { z } from "zod";
import { createApp } from "../src/app.ts";
import { listen } from "../src/listen.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";

const origin = "http://localhost:3000";
const database = await createTestDatabase();
const { db } = database;
const { auth, signIn } = await testAccounts(db, origin);
const server = listen(createApp({ db, auth }), 0);
const base = server.url.origin;
const api = `${base}/api`;
const device = `${api}/auth/device`;

afterAll(async () => {
  await server.stop(true);
  await database.close();
});

beforeAll(async () => {
  expect((await fetch(`${base}/health`)).status).toBe(200);
  expect((await fetch(`${base}/ready`)).status).toBe(503);
  await migrateAccounts(db);
  await migrateAccounts(db);
  expect((await fetch(`${base}/ready`)).status).toBe(200);
});

function post(url: string, data: object, headers: Headers | Record<string, string>) {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("content-type", "application/json");
  return fetch(url, { method: "POST", headers: requestHeaders, body: JSON.stringify(data) });
}

async function requestCode() {
  const response = await post(`${device}/code`, { client_id: cliClientId }, {});
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return z
    .object({
      device_code: z.string().min(1),
      user_code: z.string().length(8),
      verification_uri: z.literal(`${origin}/device`),
      interval: z.number().positive(),
    })
    .parse(await response.json());
}

function redeem(code: string) {
  return post(
    `${device}/token`,
    {
      client_id: cliClientId,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: code,
    },
    {},
  );
}

test("only the configured GitHub OAuth callback and approved endpoints are exposed", async () => {
  const response = await post(
    `${api}/auth/sign-in/social`,
    { provider: "github", callbackURL: "/device" },
    { origin },
  );
  expect(response.status).toBe(200);
  const result = z.object({ url: z.url() }).parse(await response.json());
  const url = new URL(result.url);
  expect(url.origin).toBe("https://github.com");
  expect(url.searchParams.get("redirect_uri")).toBe(`${origin}/api/auth/callback/github`);
  expect(url.searchParams.get("client_id")).toBe("harness-test");
  expect(url.searchParams.get("state")).toBeTruthy();
  expect((await fetch(`${api}/auth/get-session`)).status).toBe(404);
  expect((await post(`${api}/auth/sign-up/email`, {}, { origin })).status).toBe(404);
  const invalid = await post(`${device}/code`, { client_id: "unregistered" }, {});
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ error: "invalid_client" });
});

test("only the claiming account can approve, and CLI logout leaves its browser signed in", async () => {
  const owner = await signIn("owner");
  const stranger = await signIn("stranger");
  const code = await requestCode();
  const url = `${device}?user_code=${code.user_code}`;
  const input = { userCode: code.user_code };
  expect((await fetch(`${api}/me`)).status).toBe(401);
  expect((await fetch(url)).status).toBe(401);
  const crossSite = new Headers(stranger.headers);
  crossSite.set("sec-fetch-site", "cross-site");
  expect((await fetch(url, { headers: crossSite })).status).toBe(403);
  const claim = await fetch(url, { headers: owner.headers });
  expect(await claim.json()).toMatchObject({ client_id: cliClientId, status: "pending" });
  expect((await post(`${device}/approve`, input, stranger.headers)).status).toBe(403);
  expect((await post(`${device}/deny`, input, stranger.headers)).status).toBe(403);
  const foreign = new Headers(owner.headers);
  foreign.set("origin", "https://foreign.example");
  expect((await post(`${device}/approve`, input, foreign)).status).toBe(403);
  expect((await post(`${device}/approve`, input, owner.headers)).ok).toBe(true);

  const grant = await redeem(code.device_code);
  expect(grant.status).toBe(200);
  const { access_token } = z.object({ access_token: z.string().min(1) }).parse(await grant.json());
  expect((await redeem(code.device_code)).status).toBe(400);
  const headers = { authorization: `Bearer ${access_token}` };
  const me = await fetch(`${api}/me`, { headers });
  expect(me.headers.get("cache-control")).toBe("no-store");
  expect(me.headers.has("set-auth-token")).toBe(false);
  expect(await me.json()).toEqual({ id: owner.user.id, name: "owner", email: "owner@example.com" });
  expect((await post(`${api}/auth/sign-out`, {}, headers)).ok).toBe(true);
  expect((await fetch(`${api}/me`, { headers })).status).toBe(401);
  expect((await fetch(`${api}/me`, { headers: owner.headers })).status).toBe(200);
});

test("pending, slow polling, denial and expiration cannot issue credentials", async () => {
  const { headers } = await signIn("reviewer");
  const pending = await requestCode();
  expect(await (await redeem(pending.device_code)).json()).toMatchObject({
    error: "authorization_pending",
  });
  expect(await (await redeem(pending.device_code)).json()).toMatchObject({ error: "slow_down" });
  const denied = await requestCode();
  await fetch(`${device}?user_code=${denied.user_code}`, { headers });
  const decision = await post(`${device}/deny`, { userCode: denied.user_code }, headers);
  expect(decision.ok).toBe(true);
  expect(await (await redeem(denied.device_code)).json()).toMatchObject({ error: "access_denied" });
  const expired = await requestCode();
  await db.$client.query(
    "UPDATE device_code SET expires_at = (now() AT TIME ZONE 'UTC') - interval '1 day' WHERE user_code = $1",
    [expired.user_code],
  );
  expect(await (await redeem(expired.device_code)).json()).toMatchObject({
    error: "expired_token",
  });
});
