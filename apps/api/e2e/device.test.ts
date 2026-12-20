import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { migrateAccounts } from "@repo/account-db/migrations";
import { modelIdSchema, selectionReceiptSchema } from "@repo/contracts/models";
import { chromium, type Page } from "playwright";
import { z } from "zod";
import { createApp } from "../src/app.ts";
import { listen } from "../src/listen.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";
import { confirm } from "./device.ts";
import {
  checkPreferences,
  firstModel,
  holdPreferenceResponse,
  secondModel,
} from "./preferences.ts";
import { createTerminal, type Terminal } from "./terminal.ts";

async function startWebsite() {
  const web = Bun.spawn(
    ["node", "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "0"],
    {
      cwd: resolve(import.meta.dir, "../../web"),
      env: { PATH: process.env.PATH, NEXT_TELEMETRY_DISABLED: "1" },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const reader = web.stdout.getReader();
  let output = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error("The account website exited before becoming ready.");
      output += new TextDecoder().decode(value);
      if (!output.includes("Ready in")) continue;
      const origin = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (!origin) throw new Error("The account website did not report a local origin.");
      return { web, origin };
    }
  } catch (error) {
    web.kill();
    await web.exited;
    throw error;
  } finally {
    reader.releaseLock();
  }
}

const queueReceipt = z.strictObject({
  requestId: z.uuid(),
  operationId: z.uuid(),
  conversationId: z.uuid(),
  taskId: z.uuid(),
  turnId: z.uuid(),
  status: z.literal("claimed"),
  model: selectionReceiptSchema,
  replayed: z.boolean(),
});

async function checkQueue(page: Page, terminal: Terminal) {
  const requestId = crypto.randomUUID();
  const prompt = "Where is the session stored?";
  async function submit(scope: "account" | "local") {
    const result = await terminal.queue(scope, requestId, prompt, null);
    expect(result.stderr).toBe("");
    expect(result.exit).toBe(0);
    const receipt = queueReceipt.parse(JSON.parse(result.stdout));
    expect(receipt.requestId).toBe(requestId);
    return receipt;
  }

  const list = await terminal.models();
  expect(list.exit).toBe(0);
  const view = z
    .object({
      models: z.array(
        z.object({
          id: z.string(),
          availability: z.object({ ask: z.object({ status: z.string() }) }),
        }),
      ),
    })
    .parse(JSON.parse(list.stdout));
  expect(
    view.models.find((model) => model.id === "openai/gpt-5-mini")?.availability.ask.status,
  ).toBe("restricted");
  expect(view.models.find((model) => model.id === firstModel)?.availability.ask.status).toBe(
    "unknown",
  );
  const managed = await submit("account");
  const local = await submit("local");
  expect(managed.replayed).toBe(false);
  expect(managed.model?.connection).toBe("managed");
  expect(local.model?.connection).toBe("local");
  expect(managed.model?.id).toBe(firstModel);
  expect(local.model?.id).toBe(modelIdSchema.parse("openai/gpt-5-mini"));
  expect((await page.request.get("/v1/models")).headers()["cache-control"]).toContain("no-store");
  expect(local.replayed).toBe(false);
  expect(local.operationId).not.toBe(managed.operationId);
  expect(local.conversationId).not.toBe(managed.conversationId);

  async function whileSignedOut() {
    expect((await terminal.models()).exit).toBe(1);
    const denied = await terminal.queue("account", requestId, prompt, null);
    expect(denied.exit).toBe(1);
    expect(denied.stdout).toBe("");
    expect(denied.stderr).toContain("Not signed in");
    expect(await submit("local")).toEqual({ ...local, replayed: true });
  }
  async function replay() {
    expect(await submit("account")).toEqual({ ...managed, replayed: true });
  }
  return { whileSignedOut, replay };
}

async function checkAccount(page: Page, terminal: Terminal) {
  const { origin } = terminal;
  await confirm(page, terminal, "Deny");
  expect((await terminal.exec("whoami", origin)).exit).toBe(1);
  await confirm(page, terminal, "Approve");
  const account = await terminal.exec("whoami", origin);
  expect(account.exit).toBe(0);
  expect(account.stdout).toContain("developer@example.com");
  expect(await terminal.exec("login", origin)).toEqual(account);
  await terminal.selectProfile(crypto.randomUUID());
  expect((await terminal.exec("whoami", origin)).exit).toBe(1);
  await terminal.selectProfile(terminal.profile);
  expect((await terminal.exec("whoami", origin.replace("127.0.0.1", "localhost"))).exit).toBe(1);
  return checkQueue(page, terminal);
}

async function signOut(page: Page, terminal: Terminal) {
  const { origin } = terminal;
  expect((await terminal.exec("logout", origin)).stdout).toBe("Signed out.\n");
  expect((await terminal.exec("whoami", origin)).exit).toBe(1);
  await page.goto("/login");
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("button", { name: "Continue with GitHub" }).waitFor();
}

test("browser approval and fresh CLI logins preserve account-scoped retries and private history across logout", async () => {
  const database = await createTestDatabase();
  const cleanup: Array<() => Promise<unknown>> = [database.close];
  try {
    const { db } = database;
    await migrateAccounts(db);
    const { web, origin } = await startWebsite();
    cleanup.unshift(async () => {
      if (web.exitCode === null && web.signalCode === null) web.kill();
      await web.exited;
    });
    const { auth, signIn } = await testAccounts(db, origin);
    const app = createApp({
      auth,
      db,
      models: {
        catalogue: "bundled",
        accounts: new Map(),
        allowedModels: [firstModel, secondModel],
      },
    });
    const response = holdPreferenceResponse(app);
    const api = listen(response.app, 3001);
    cleanup.unshift(() => api.stop(true));
    const terminal = await createTerminal(origin);
    cleanup.unshift(terminal.close);
    const second = await createTerminal(origin);
    cleanup.unshift(second.close);
    const browser = await chromium.launch();
    cleanup.unshift(() => browser.close());
    const page = await browser.newPage({ baseURL: origin });
    page.setDefaultTimeout(8_000);
    expect((await page.request.get("/v1/models")).status()).toBe(401);
    await page.goto("/");
    await page.getByRole("link", { name: "Verify a device" }).click();
    await page.getByRole("button", { name: "Continue with GitHub" }).waitFor();
    const login = await signIn("developer");
    await page.context().addCookies(login.cookies);
    const queued = await checkAccount(page, terminal);
    const other = await signIn("other");
    const otherPage = await browser.newPage({ baseURL: origin });
    otherPage.setDefaultTimeout(8_000);
    await otherPage.context().addCookies(other.cookies);
    await checkPreferences({
      db,
      userId: login.user.id,
      page,
      otherPage,
      terminal,
      second,
      response,
      whileSignedOut: queued.whileSignedOut,
    });
    await queued.replay();
    await signOut(page, terminal);
    expect((await second.exec("logout", origin)).exit).toBe(0);
    web.kill();
    await web.exited;
    const offline = await terminal.exec("models", origin);
    expect(offline.exit).toBe(0);
    expect(offline.stdout).toContain("age ");
    expect(offline.stdout).toContain("Account access is unverified");
    expect(offline.stdout).toContain(secondModel);
  } finally {
    for (const close of cleanup) await close();
  }
}, 90_000);
