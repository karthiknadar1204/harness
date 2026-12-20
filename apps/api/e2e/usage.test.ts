import { expect } from "bun:test";
import type { UsageReport } from "@repo/contracts/usage";
import type { Page } from "playwright";
import { confirm } from "./device.ts";
import { deviceTest } from "./fixture.ts";
import { firstModel, secondModel } from "./preferences.ts";
import { createTerminal, events, type Terminal } from "./terminal.ts";
import { compareBrowser, recordUsage, usage } from "./usage.ts";

async function mobileView(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate<boolean>("document.documentElement.scrollWidth <= window.innerWidth"),
  ).toBe(true);
}

async function checkFilters(page: Page, terminal: Terminal, report: UsageReport, callId: string) {
  const row = report.recent.find((entry) => entry.callId === callId);
  if (!row) throw new Error("Missing coding request.");
  const day = row.createdAt.slice(0, 10);
  const selected = await usage(terminal, [
    "--from",
    day,
    "--to",
    day,
    "--model",
    firstModel,
    "--purpose",
    "coding",
  ]);
  expect(selected.totals).toMatchObject({
    calls: 1,
    pending: 0,
    inputTokens: 1200,
    outputTokens: 120,
    costUsd: "0.0054",
  });
  expect(selected.recent).toEqual([row]);
  const from = page.getByLabel("From", { exact: true });
  await from.fill("1970-01-01");
  await page.getByRole("button", { name: "Apply" }).click();
  await page.getByRole("alert").filter({ hasText: "366" }).waitFor();
  await from.fill(day);
  await page.getByLabel("To", { exact: true }).fill(day);
  await page.getByRole("combobox", { name: "Model" }).selectOption(firstModel);
  await page.getByRole("combobox", { name: "Purpose" }).selectOption("coding");
  await compareBrowser(page, selected, () => page.getByRole("button", { name: "Apply" }).click());
  await compareBrowser(page, report, () => page.getByRole("button", { name: "Reset" }).click());
}

async function revokeCli(page: Page, terminal: Terminal) {
  await page.getByRole("link", { name: "Devices", exact: true }).click();
  const current = page.getByRole("listitem").filter({ hasText: "This session" });
  await current.waitFor();
  await mobileView(page);
  expect(await current.innerText()).toContain("Browser");
  expect(await current.getByRole("button").count()).toBe(0);
  const revoke = page
    .getByRole("listitem")
    .filter({ hasText: "Harness CLI" })
    .getByRole("button", { name: "Revoke" });
  await revoke.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect((await terminal.exec("whoami", terminal.origin)).exit).toBe(0);
  await revoke.click();
  await dialog.getByRole("button", { name: "Revoke access" }).click();
  await page.getByText("Access revoked.", { exact: true }).waitFor();
  await current.waitFor();
  expect(await revoke.count()).toBe(0);
  const denied = await terminal.capture(["usage", "--json"], terminal.origin, null);
  expect(denied.exit).toBe(1);
  expect(denied.stdout).toBe("");
  expect(denied.stderr).toContain("revoked");
  expect((await terminal.execProject("account", crypto.randomUUID(), "/usage")).exit).toBe(1);
}

deviceTest(
  "browser and CLI agree on account usage before and after device revocation",
  async ({ db, page, otherPage, login, other, terminal, stopWebsite }, cleanup) => {
    const second = await createTerminal(terminal.origin);
    cleanup.unshift(second.close);
    await confirm(page, terminal, "Approve");
    await confirm(otherPage, second, "Approve");
    const coding = await recordUsage(db, login.user.id, {
      modelId: firstModel,
      purpose: "answer",
      inputTokens: 1200,
      outputTokens: 120,
      costUsd: "0.0054",
    });
    await recordUsage(db, login.user.id, {
      modelId: secondModel,
      purpose: "plan",
      inputTokens: 790,
      outputTokens: 260,
      costUsd: "0.000887",
    });
    await recordUsage(db, login.user.id, {
      modelId: secondModel,
      purpose: "answer",
      inputTokens: 40,
      outputTokens: 8,
      costUsd: null,
    });
    const separate = await recordUsage(db, other.user.id, {
      modelId: secondModel,
      purpose: "answer",
      inputTokens: 350,
      outputTokens: 25,
      costUsd: "0.0001675",
    });

    const owner = await usage(terminal, []);
    expect(owner.totals).toMatchObject({
      calls: 3,
      settled: 2,
      pending: 1,
      inputTokens: 1990,
      outputTokens: 380,
      costUsd: "0.006287",
      reservedUsd: "0.01",
    });
    expect(owner.recent.map((row) => row.callId)).not.toContain(separate);
    const otherReport = await usage(second, []);
    expect(otherReport.totals.calls).toBe(1);
    expect(otherReport.recent[0]?.callId).toBe(separate);
    await compareBrowser(otherPage, otherReport, () => otherPage.goto("/account/usage"));
    await page.goto("/");
    await compareBrowser(page, owner, () => page.getByRole("link", { name: "My account" }).click());
    await mobileView(page);
    await checkFilters(page, terminal, owner, coding);

    const text = await terminal.exec("usage", terminal.origin);
    expect(text.exit).toBe(0);
    expect(text.stdout).toContain(coding);
    expect(text.stdout).not.toContain(separate);
    const summary = events(await terminal.execProject("account", crypto.randomUUID(), "/usage"));
    expect(summary.outcome).toBe("success");
    if (summary.output.type !== "message") throw new Error("Expected a usage summary.");
    expect(summary.output.text).toContain("Managed account");
    expect(summary.output.text).toContain(owner.totals.costUsd);

    await revokeCli(page, terminal);
    await compareBrowser(page, owner, () =>
      page.getByRole("link", { name: "Usage", exact: true }).click(),
    );
    expect(await usage(second, [])).toEqual(otherReport);
    await stopWebsite();
    const offline = events(await terminal.execProject("local", crypto.randomUUID(), "/usage"));
    expect(offline.outcome).toBe("success");
    if (offline.output.type !== "message") throw new Error("Expected a local usage summary.");
    expect(offline.output.text).not.toContain("Managed account");
  },
);
