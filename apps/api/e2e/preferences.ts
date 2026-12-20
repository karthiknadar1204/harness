import { expect } from "bun:test";
import type { AccountDatabase } from "@repo/account-db";
import { commandEventsSchema } from "@repo/contracts/events";
import { modelIdSchema, selectionReceiptSchema } from "@repo/contracts/models";
import {
  currentPreferenceSchema,
  type PreferenceReceipt,
  preferenceReceiptSchema,
  preferenceSchema,
} from "@repo/contracts/preferences";
import { Hono } from "hono";
import type { Page } from "playwright";
import { z } from "zod";
import { confirm } from "./device.ts";
import type { Terminal } from "./terminal.ts";

export const firstModel = modelIdSchema.parse("anthropic/claude-sonnet-4.6");
export const secondModel = modelIdSchema.parse("google/gemini-2.5-flash");

const receipt = preferenceSchema.extend({
  requestId: z.uuid(),
  operationId: z.uuid(),
  replayed: z.boolean(),
  current: preferenceSchema,
});

export function holdPreferenceResponse(api: Hono) {
  const key = crypto.randomUUID();
  const committed = Promise.withResolvers<PreferenceReceipt>();
  const release = Promise.withResolvers<void>();
  const app = new Hono();
  app.use("/v1/model-preferences", async (c, next) => {
    await next();
    if (c.req.header("Idempotency-Key") !== key || c.res.status !== 201) return;
    committed.resolve(preferenceReceiptSchema.parse(await c.res.clone().json()));
    await release.promise;
  });
  app.route("/", api);
  return { app, key, committed: committed.promise, release: release.resolve };
}

type Scenario = {
  db: AccountDatabase;
  userId: string;
  page: Page;
  otherPage: Page;
  terminal: Terminal;
  second: Terminal;
  response: ReturnType<typeof holdPreferenceResponse>;
  whileSignedOut: () => Promise<void>;
};

function result({ exit, stdout, stderr }: Awaited<ReturnType<Terminal["getPreference"]>>) {
  expect(stderr).toBe("");
  expect(exit).toBe(0);
  const parsed: unknown = JSON.parse(stdout);
  return parsed;
}

async function read(terminal: Terminal) {
  return currentPreferenceSchema.parse(result(await terminal.getPreference())).preference;
}

async function save(terminal: Terminal, model: string, key: string) {
  return receipt.parse(result(await terminal.setPreference(model, key)));
}

async function operation({ db, userId }: Scenario, key: string) {
  const rows = await db.$client.query(
    `SELECT id, status, result_id FROM operations
     WHERE user_id = $1 AND kind = 'model-preference' AND key = $2`,
    [userId, key],
  );
  return rows.rows;
}

async function interruptChange(scenario: Scenario) {
  const { terminal, response, userId } = scenario;
  const child = terminal.startPreferenceChange(secondModel, response.key);
  try {
    const committed = await Promise.race([response.committed, child.exited]);
    if (typeof committed === "number") {
      throw new Error(`CLI exited before interruption. ${await new Response(child.stderr).text()}`);
    }
    expect(await operation(scenario, response.key)).toEqual([
      { id: committed.id, status: "succeeded", result_id: "2" },
    ]);
    child.kill("SIGKILL");
    await child.exited;
    expect(await new Response(child.stdout).text()).toBe("");
    expect(terminal.preferenceStatus(userId, response.key)).toBe("claimed");
    return committed.id;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    response.release();
    await child.exited;
  }
}

function events({ exit, stdout }: Awaited<ReturnType<Terminal["execProject"]>>) {
  const lines = stdout
    .trimEnd()
    .split("\n")
    .map((line): unknown => JSON.parse(line));
  const [, output, finish] = commandEventsSchema.parse(lines);
  expect(exit).toBe(finish.exitCode);
  return { output, outcome: finish.outcome };
}

async function projectStatus(terminal: Terminal, scope: "account" | "local", key: string) {
  const { output, outcome } = events(await terminal.execProject(scope, key, "/status"));
  expect(outcome).toBe("success");
  if (output.type !== "status") throw new Error("Expected project status.");
  expect(key).toBe(output.requestId);
  return output;
}

async function history(terminal: Terminal, scope: "account" | "local", input: string) {
  const { output, outcome } = events(await terminal.execProject(scope, crypto.randomUUID(), input));
  expect(outcome).toBe("success");
  if (output.type !== "message") throw new Error("Expected a history result.");
  return output.text;
}

async function checkProject(terminal: Terminal, key: string) {
  const managed = await projectStatus(terminal, "account", key);
  expect(managed).toMatchObject({
    connection: "managed",
    account: "developer@example.com",
    model: { id: secondModel, source: "account" },
  });
  const local = await projectStatus(terminal, "local", key);
  expect(local).toMatchObject({
    connection: "local",
    account: null,
    model: { id: "openai/gpt-5-mini" },
  });
  expect(local.conversationId).not.toBe(managed.conversationId);
  const list = events(await terminal.execProject("account", crypto.randomUUID(), "/model"));
  expect(list.outcome).toBe("success");
  if (list.output.type !== "models") throw new Error("Expected model choices.");
  expect(list.output.active).toBe(secondModel);
  expect(list.output.items.find((model) => model.id === "openai/gpt-5-mini")?.availability).toEqual(
    {
      status: "restricted",
      reason: "model_policy",
    },
  );
  const rejected = events(
    await terminal.execProject("account", crypto.randomUUID(), "/model openai/gpt-5-mini"),
  );
  expect(rejected.outcome).toBe("invalid");
  const prompt = events(
    await terminal.execProject("account", crypto.randomUUID(), "Inspect project"),
  );
  expect(prompt.outcome).toBe("unavailable");
  return managed;
}

async function checkIsolation(
  { db, userId, terminal, otherPage, response, whileSignedOut }: Scenario,
  original: z.infer<typeof receipt>,
) {
  const key = crypto.randomUUID();
  const owner = await checkProject(terminal, key);
  expect(await history(terminal, "account", "/search Inspect")).toContain("Inspect project");
  expect((await terminal.exec("logout", terminal.origin)).exit).toBe(0);
  const blocked = await terminal.execProject("account", key, "/status");
  expect(blocked.exit).toBe(1);
  expect(blocked.stdout).toBe("");
  expect(blocked.stderr).toContain("Not signed in");
  expect((await terminal.getPreference()).exit).toBe(1);
  const hidden = await terminal.execProject("account", crypto.randomUUID(), "/history");
  expect(hidden.exit).toBe(1);
  expect(hidden.stdout).toBe("");
  expect(hidden.stderr).toContain("Not signed in");
  expect(await history(terminal, "local", "/sessions")).not.toContain(owner.conversationId);
  expect(await history(terminal, "local", "/search Inspect")).not.toContain("Inspect project");
  await whileSignedOut();
  await confirm(otherPage, terminal, "Approve");
  expect((await terminal.exec("whoami", terminal.origin)).stdout).toContain("other@example.com");
  expect(await read(terminal)).toBeNull();
  const other = await projectStatus(terminal, "account", key);
  expect(other).toMatchObject({
    connection: "managed",
    account: "other@example.com",
    model: { id: firstModel, source: "default" },
  });
  expect(other.conversationId).not.toBe(owner.conversationId);
  const sessions = await history(terminal, "account", "/sessions");
  expect(sessions).toContain(other.conversationId);
  expect(sessions).not.toContain(owner.conversationId);
  expect(await history(terminal, "account", "/search Inspect")).not.toContain("Inspect project");
  const denied = await otherPage.request.get(`/api/operations/${original.operationId}`);
  expect(denied.status()).toBe(404);
  const separate = await save(terminal, firstModel, original.requestId);
  expect(separate.replayed).toBe(false);
  expect(separate.revision).toBe(1);
  expect(separate.operationId).not.toBe(original.operationId);
  const migrated = await db.$client.query(
    "SELECT id FROM operations WHERE user_id <> $1 AND key = $2",
    [userId, response.key],
  );
  expect(migrated.rows).toEqual([]);
  expect(terminal.preferenceStatus(userId, response.key)).toBe("claimed");
  expect((await terminal.exec("logout", terminal.origin)).exit).toBe(0);
  return { owner: owner.conversationId, other: other.conversationId };
}

async function checkSelection(terminal: Terminal) {
  async function queue(scope: "account" | "local", model: string | null) {
    const output = await terminal.queue(scope, crypto.randomUUID(), "Inspect project", model);
    return z.object({ model: selectionReceiptSchema }).parse(result(output)).model;
  }

  expect(await queue("account", null)).toMatchObject({ id: secondModel, source: "account" });
  expect(await queue("local", null)).toMatchObject({ id: "openai/gpt-5-mini", source: "default" });
  await terminal.setProfileModel(firstModel);
  expect(await queue("account", null)).toMatchObject({ id: firstModel, source: "profile" });
  expect(await queue("account", secondModel)).toMatchObject({
    id: secondModel,
    source: "explicit",
  });
}

export async function checkPreferences(scenario: Scenario) {
  const { db, userId, page, terminal, second, response } = scenario;
  const key = crypto.randomUUID();
  expect(await read(terminal)).toBeNull();
  expect(await operation(scenario, key)).toEqual([]);
  await confirm(page, second, "Approve");
  for (const client of [terminal, second]) {
    expect((await client.exec("whoami", client.origin)).stdout).toContain("developer@example.com");
  }
  const sessions = await db.$client.query("SELECT DISTINCT id FROM session WHERE user_id = $1", [
    userId,
  ]);
  expect(sessions.rows).toHaveLength(3);

  const unavailable = await terminal.setPreference("unknown/missing", key);
  expect(unavailable.exit).toBe(1);
  expect(unavailable.stderr).toContain("unavailable");
  const restricted = await terminal.setPreference("openai/gpt-5-mini", key);
  expect(restricted.exit).toBe(1);
  expect(restricted.stderr).toContain("restricted");
  expect(await read(terminal)).toBeNull();
  expect(await operation(scenario, key)).toEqual([]);
  const [left, right] = await Promise.all([
    save(terminal, firstModel, key),
    save(second, firstModel, key),
  ]);
  const initial = { modelId: firstModel, revision: 1 };
  expect(left).toMatchObject({ ...initial, current: initial, requestId: key });
  expect(right).toEqual({ ...left, replayed: !left.replayed });
  const conflict = await terminal.setPreference(secondModel, key);
  expect(conflict.exit).toBe(1);
  expect(conflict.stderr.toLowerCase()).toContain("conflict");
  expect(await read(second)).toEqual(initial);

  const committedId = await interruptChange(scenario);
  const remoteConflict = await second.setPreference(firstModel, response.key);
  expect(remoteConflict.exit).toBe(1);
  expect(remoteConflict.stderr.toLowerCase()).toContain("conflict");
  expect(await save(second, secondModel, response.key)).toMatchObject({
    operationId: committedId,
    replayed: true,
    revision: 2,
  });
  const conversations = await checkIsolation(scenario, left);
  await confirm(page, terminal, "Approve");
  const restored = await history(terminal, "account", "/sessions");
  expect(restored).toContain(conversations.owner);
  expect(restored).not.toContain(conversations.other);
  expect(await history(terminal, "account", "/history")).toContain("Inspect project");
  expect(await history(terminal, "account", "/search Inspect")).toContain("Inspect project");
  const latest = { modelId: secondModel, revision: 2 };
  expect(await save(terminal, secondModel, response.key)).toEqual({
    ...latest,
    current: latest,
    requestId: response.key,
    operationId: committedId,
    replayed: true,
  });
  expect(terminal.preferenceStatus(userId, response.key)).toBe("succeeded");
  expect(await save(terminal, firstModel, key)).toEqual({
    ...left,
    current: latest,
    replayed: true,
  });
  expect(await read(second)).toEqual(latest);
  expect(await operation(scenario, key)).toEqual([
    { id: left.operationId, status: "succeeded", result_id: "1" },
  ]);
  expect(await operation(scenario, response.key)).toEqual([
    { id: committedId, status: "succeeded", result_id: "2" },
  ]);
  const saved = await db.$client.query(
    "SELECT model_id, revision FROM model_preferences WHERE user_id = $1",
    [userId],
  );
  expect(saved.rows).toEqual([{ model_id: secondModel, revision: 2 }]);
  await checkSelection(second);
  await db.$client.query(
    "UPDATE operations SET finished_at = clock_timestamp() - interval '8 days' WHERE id = $1",
    [left.operationId],
  );
  const expired = await terminal.setPreference(firstModel, key);
  expect(expired.exit).toBe(1);
  expect(expired.stderr).toContain("expired");
  expect(expired.stderr).not.toContain("Retry the same");
  expect(await read(terminal)).toEqual(latest);
  const calls = await db.$client.query("SELECT id FROM operations WHERE kind='model-call'");
  expect(calls.rows).toEqual([]);
}
