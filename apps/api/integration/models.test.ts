import { afterAll, beforeAll, expect, test } from "bun:test";
import { migrateAccounts } from "@repo/account-db/migrations";
import { managedCatalogueSchema, modelIdSchema } from "@repo/contracts/models";
import type { ModelPolicy } from "@repo/models";
import { bundledCatalogue } from "@repo/models/catalogue";
import { z } from "zod";
import { createApp } from "../src/app.ts";
import { listen } from "../src/listen.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";

const database = await createTestDatabase();
const { db } = database;
const { auth, signIn, login } = await testAccounts(db, "http://localhost:3000");
const candidate = modelIdSchema.parse("openai/gpt-5-mini");
const accounts = new Map<string, Map<typeof candidate, ModelPolicy>>();
const server = listen(
  createApp({ auth, db, models: { catalogue: "bundled", accounts, allowedModels: null } }),
  0,
);
const origin = server.url.origin;
const url = `${origin}/v1/models`;
const eligible: ModelPolicy = {
  adapter: "supported",
  allowedModels: [candidate],
  access: "granted",
  spend: "within-limit",
  compatibility: "unknown",
};

beforeAll(() => migrateAccounts(db));
afterAll(async () => {
  await server.stop(true);
  await database.close();
});

const status = z.object({
  status: z.enum(["available", "restricted", "unavailable", "unknown"]),
  reason: z.string(),
});
const listing = z.object({
  source: z.literal("bundled"),
  revision: z.string(),
  models: z.array(
    z.object({
      id: modelIdSchema,
      codeCapability: z.string(),
      availability: z.object({ ask: status, plan: status, code: status }),
    }),
  ),
});

async function readModels(path: string, headers: Headers) {
  const response = await fetch(path, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const text = await response.text();
  const decoded: unknown = JSON.parse(text);
  const { revision, models } = listing.parse(decoded);
  expect(managedCatalogueSchema.parse(decoded).catalogue.revision).toBe(revision);
  const snapshot = bundledCatalogue();
  expect(revision).toBe(snapshot.revision);
  expect(models.map((m) => m.id)).toEqual(snapshot.models.map((m) => m.id));
  const entry = models.find((m) => m.id === candidate);
  if (!entry) throw new Error("Expected the bundled candidate.");
  return { entry, text, models };
}

test("only authenticated GET requests can list managed models, even after warming the cache", async () => {
  const missing = await fetch(url);
  expect(missing.status).toBe(401);
  expect(missing.headers.get("cache-control")).toBe("private, no-store");
  const session = await signIn("catalogue");
  const headers = new Headers({ authorization: `Bearer ${session.token}` });
  const { entry, text } = await readModels(url, headers);
  expect(entry.availability.ask.status).toBe("unknown");
  expect(entry.availability.code.reason).toBe("compatibility_unverified");
  expect(text).not.toContain(session.user.id);
  expect(text).not.toContain(session.token);
  expect((await fetch(url, { method: "POST", headers })).status).toBe(404);
  expect((await fetch(`${origin}/api/auth/sign-out`, { method: "POST", headers })).status).toBe(
    200,
  );
  expect((await fetch(url, { headers })).status).toBe(401);
});

test("policy checks stay scoped to the verified account, service and mode", async () => {
  const owner = await signIn("permitted");
  const other = await signIn("restricted");
  accounts.set(owner.user.id, new Map([[candidate, eligible]]));
  accounts.set(other.user.id, new Map([[candidate, { ...eligible, access: "denied" }]]));
  const { entry } = await readModels(url, owner.headers);
  expect(entry.codeCapability).toBe("unverified");
  expect(entry.availability.ask.status).toBe("available");
  expect(entry.availability.plan.status).toBe("available");
  expect(entry.availability.code).toEqual({
    status: "unknown",
    reason: "compatibility_unverified",
  });

  const denied = await readModels(`${url}?userId=${owner.user.id}`, other.headers);
  expect(denied.entry.availability.ask).toEqual({ status: "restricted", reason: "access_denied" });
  const next = await login(owner.user.id);
  expect((await readModels(url, next.headers)).entry).toEqual(entry);

  const separate = listen(createApp({ auth, db }), 0);
  try {
    const isolated = await readModels(`${separate.url.origin}/v1/models`, owner.headers);
    expect(isolated.entry.availability.ask.status).toBe("unknown");
  } finally {
    await separate.stop(true);
  }
});

test("spend caps and unsupported adapters prevent selection even with verified tool compatibility", async () => {
  const limited = await signIn("limited");
  const unsupported = await signIn("unsupported");
  const verified = { ...eligible, compatibility: "verified" } satisfies ModelPolicy;
  accounts.set(limited.user.id, new Map([[candidate, { ...verified, spend: "exhausted" }]]));
  accounts.set(
    unsupported.user.id,
    new Map([[candidate, { ...verified, adapter: "unsupported" }]]),
  );
  const cap = await readModels(url, limited.headers);
  expect(cap.entry.availability.code).toEqual({ status: "restricted", reason: "spend_limit" });
  const disabled = await readModels(url, unsupported.headers);
  expect(disabled.entry.availability.ask).toEqual({
    status: "unavailable",
    reason: "unsupported_adapter",
  });
});

test("a deployment allowlist limits every account and cannot grant inference access", async () => {
  const owner = await signIn("allowlist");
  const newcomer = await signIn("newcomer");
  accounts.set(owner.user.id, new Map([[candidate, eligible]]));
  const allowed = modelIdSchema.parse("anthropic/claude-sonnet-4.6");
  const instance = listen(
    createApp({ auth, db, models: { catalogue: "bundled", accounts, allowedModels: [allowed] } }),
    0,
  );
  try {
    for (const { headers } of [owner, newcomer]) {
      const { entry, models } = await readModels(`${instance.url.origin}/v1/models`, headers);
      expect(entry.availability.ask).toEqual({ status: "restricted", reason: "model_policy" });
      expect(entry.availability.code.status).toBe("restricted");
      const permitted = models.find((m) => m.id === allowed);
      expect(permitted?.availability.ask.status).toBe("unknown");
      expect(permitted?.availability.code.status).toBe("unknown");
    }
  } finally {
    await instance.stop(true);
  }
});
