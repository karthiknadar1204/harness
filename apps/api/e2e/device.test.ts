import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { migrateAccounts } from "@repo/account-db/migrations";
import { chromium, type Page } from "playwright";
import { createApp } from "../src/app.ts";
import { listen } from "../src/listen.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";
import { createTerminal } from "./terminal.ts";

const origin = "http://127.0.0.1:4173";

async function startWebsite() {
  const web = Bun.spawn(
    ["node", "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "4173"],
    {
      cwd: resolve(import.meta.dir, "../../web"),
      env: { PATH: process.env.PATH, NEXT_TELEMETRY_DISABLED: "1" },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const reader = web.stdout.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error("The account website exited before becoming ready.");
      if (new TextDecoder().decode(value).includes("Ready in")) return web;
    }
  } finally {
    reader.releaseLock();
  }
}

type Terminal = Awaited<ReturnType<typeof createTerminal>>;

async function confirm(page: Page, terminal: Terminal, action: "Approve" | "Deny") {
  const { code, child, stderr } = await terminal.login();
  try {
    const prefilled = action === "Approve";
    await page.goto(prefilled ? `/device?user_code=${code}` : "/device");
    const input = page.getByLabel("Device code");
    await input.waitFor();
    if (prefilled) expect(await input.inputValue()).toBe(code);
    else await input.fill(code.toLowerCase());
    await page.getByRole("button", { name: "Review code" }).click();
    await page.getByText(code, { exact: true }).waitFor();
    await page.getByRole("button", { name: action }).click();
    const approved = action === "Approve";
    await page
      .getByRole("heading", { name: approved ? "Device approved" : "Request denied" })
      .waitFor();
    expect(await child.exited).toBe(approved ? 0 : 1);
    if (approved) expect(await stderr).toBe("");
    else expect(await stderr).toContain("denied");
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}

async function checkAccount(page: Page, terminal: Terminal) {
  await confirm(page, terminal, "Deny");
  expect((await terminal.exec("whoami", origin)).exit).toBe(1);
  await confirm(page, terminal, "Approve");
  const account = await terminal.exec("whoami", origin);
  expect(account.exit).toBe(0);
  expect(account.stdout).toContain("developer@example.com");
  expect(await terminal.exec("login", origin)).toEqual(account);
  await terminal.selectProfile("other");
  expect((await terminal.exec("whoami", origin)).exit).toBe(1);
  await terminal.selectProfile(terminal.profile);
  expect((await terminal.exec("whoami", "http://localhost:4173")).exit).toBe(1);
  expect((await terminal.exec("logout", origin)).stdout).toBe("Signed out.\n");
  expect((await terminal.exec("whoami", origin)).exit).toBe(1);
  await page.goto("/login");
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("button", { name: "Continue with GitHub" }).waitFor();
}

test("a real browser approves or denies the compiled CLI and both sessions sign out independently", async () => {
  const database = await createTestDatabase();
  const cleanup: Array<() => Promise<unknown>> = [database.close];
  try {
    const { db } = database;
    await migrateAccounts(db);
    const { auth, signIn } = await testAccounts(db, origin);
    const api = listen(createApp({ auth, db }), 3001);
    cleanup.unshift(() => api.stop(true));
    const site = await startWebsite();
    cleanup.unshift(async () => {
      site.kill();
      await site.exited;
    });
    const terminal = await createTerminal(origin);
    cleanup.unshift(terminal.close);
    const browser = await chromium.launch();
    cleanup.unshift(() => browser.close());
    const page = await browser.newPage({ baseURL: origin });
    page.setDefaultTimeout(8_000);
    await page.goto("/");
    await page.getByRole("link", { name: "Verify a device" }).click();
    await page.getByRole("button", { name: "Continue with GitHub" }).waitFor();
    const login = await signIn("developer");
    await page.context().addCookies(login.cookies);
    await checkAccount(page, terminal);
  } finally {
    for (const close of cleanup) await close();
  }
}, 60_000);
