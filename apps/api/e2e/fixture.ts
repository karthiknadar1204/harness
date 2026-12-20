import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { migrateAccounts } from "@repo/account-db/migrations";
import { Hono } from "hono";
import { chromium } from "playwright";
import { createApp } from "../src/app.ts";
import { listen } from "../src/listen.ts";
import type { GenerationConfig } from "../src/services/quota.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";
import { firstModel, holdPreferenceResponse, secondModel } from "./preferences.ts";
import { createTerminal } from "./terminal.ts";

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

type Cleanup = Array<() => Promise<unknown>>;

async function startDevices(cleanup: Cleanup, generation: GenerationConfig | null) {
  const database = await createTestDatabase();
  cleanup.unshift(database.close);
  const { db } = database;
  await migrateAccounts(db);
  const { web, origin } = await startWebsite();
  async function stopWebsite() {
    if (web.exitCode === null && web.signalCode === null) web.kill("SIGKILL");
    await web.exited;
  }
  let api: ReturnType<typeof listen> | undefined;
  cleanup.unshift(async () => {
    await stopWebsite();
    await api?.stop(true);
  });
  const { auth, signIn } = await testAccounts(db, origin);
  const app = createApp({
    auth,
    db,
    generation,
    models: {
      catalogue: "bundled",
      accounts: new Map(),
      allowedModels: generation ? null : [firstModel, secondModel],
    },
  });
  const response = holdPreferenceResponse(app);
  const router = new Hono();
  let interrupt = false;
  let stopped: Promise<void> | undefined;
  router.use("/v1/history/:id", async (c, next) => {
    await next();
    if (interrupt && c.req.method === "PUT" && c.res.ok) {
      interrupt = false;
      stopped = api?.stop(true);
    }
  });
  router.route("/", response.app);
  const target = new URL(process.env.HARNESS_API_ORIGIN ?? "http://127.0.0.1:3001");
  const apiPort = Number(target.port);
  if (
    target.protocol !== "http:" ||
    !["localhost", "127.0.0.1"].includes(target.hostname) ||
    !apiPort
  )
    throw new Error("Account tests require a local HTTP API with an explicit port.");
  api = listen(router, apiPort);
  async function loseUploadResponse(run: () => Promise<void>) {
    interrupt = true;
    await run();
    if (!stopped || interrupt) throw new Error("Expected an interrupted upload.");
    await stopped;
    stopped = undefined;
    api = listen(router, apiPort);
  }
  const terminal = await createTerminal(origin);
  cleanup.unshift(terminal.close);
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
  const other = await signIn("other");
  const otherPage = await browser.newPage({ baseURL: origin });
  otherPage.setDefaultTimeout(8_000);
  await otherPage.context().addCookies(other.cookies);
  return { db, stopWebsite, page, otherPage, terminal, login, other, response, loseUploadResponse };
}

type Scenario = (
  devices: Awaited<ReturnType<typeof startDevices>>,
  cleanup: Cleanup,
) => Promise<void>;

export async function withDevices(generation: GenerationConfig | null, run: Scenario) {
  const cleanup: Cleanup = [];
  try {
    await run(await startDevices(cleanup, generation), cleanup);
  } finally {
    for (const close of cleanup) await close();
  }
}

export function deviceTest(name: string, run: Scenario) {
  test(name, () => withDevices(null, run), 90_000);
}
