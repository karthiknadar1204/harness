import { expect } from "bun:test";
import { historyDetailSchema, historyListSchema } from "@repo/contracts/history";
import type { Page } from "playwright";
import { confirm } from "./device.ts";
import { deviceTest } from "./fixture.ts";
import { checkPublicSite } from "./public-site.ts";
import { events, type Terminal } from "./terminal.ts";

async function interact(terminal: Terminal, steps: Parameters<Terminal["interact"]>[0]) {
  const result = await terminal.interact(steps);
  if (result.exit !== 0) throw new Error(`${result.stderr}\n${result.stdout.slice(-1900)}`);
  expect(result.stderr).toBe("");
  return result.stdout;
}

const approve = [{ expect: "Approve once · share-history" }, { send: "y" }];
const selection = "/share-history 1,3 --redact 1:2";
async function interrupt(terminal: Terminal) {
  const output = await interact(terminal, [
    { send: `${selection}\r` },
    { expect: "Upload body" },
    ...approve,
    { expect: "Upload unconfirmed." },
  ]);
  expect(output).toContain("[REDACTED]");
  for (const excluded of ["personal note", "hidden-value", "/home/test", "not selected"])
    expect(output).not.toContain(excluded);
}

async function list(page: Page) {
  const result = await page.request.get("/v1/history");
  expect(result.status()).toBe(200);
  return historyListSchema.parse(await result.json()).items;
}

async function downloadSelected(page: Page, id: string) {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Clear selection").click();
  expect(await button("Download JSON").isDisabled()).toBe(true);
  await page.getByRole("checkbox", { name: "Select message 2" }).check();
  for (const format of ["JSON", "Markdown"]) {
    const [file] = await Promise.all([
      page.waitForEvent("download"),
      button(`Download ${format}`).click(),
    ]);
    expect(file.suggestedFilename()).toBe(`harness-${id}-r1.${format === "JSON" ? "json" : "md"}`);
    const body = await Bun.file(await file.path()).text();
    expect(body).toContain("Calculate the discount");
    expect(body).not.toContain("Review the subtotal");
    if (format === "JSON") expect(JSON.parse(body).messages).toHaveLength(1);
  }
}

deviceTest(
  "private sharing requires approval, follows the account across retries and respects cloud deletion",
  async ({ terminal, page, otherPage, loseUploadResponse }) => {
    await checkPublicSite(page);
    await confirm(page, terminal, "Approve");
    for (const text of [
      "Review the subtotal\npersonal note\nAPI_KEY=hidden-value\nsee /home/test/src",
      "not selected ".repeat(400),
      "Calculate the discount",
    ]) {
      expect(events(await terminal.execProject("account", crypto.randomUUID(), text)).outcome).toBe(
        "unavailable",
      );
    }
    expect(await list(page)).toEqual([]);
    const denied = await terminal.execProject("account", crypto.randomUUID(), selection);
    expect(denied.exit).toBe(1);
    expect(denied.stdout).toContain("interactive terminal");
    await interact(terminal, [
      { send: "/share-history\r" },
      { expect: "3 · user" },
      { send: "/share-history show 1\r" },
      { expect: "personal note" },
      { send: "/share-history 2\r" },
      { expect: "↓ Next page" },
      { review: "share-history" },
      { send: "n" },
      { expect: "Sharing cancelled." },
      { send: `${selection}\r` },
      { expect: "Approve once · share-history" },
      { send: "n" },
      { expect: "Sharing cancelled." },
    ]);
    await page.goto("/account/history");
    await page.getByText("No conversations shared yet").waitFor();
    await loseUploadResponse(() => interrupt(terminal));
    const before = await list(page);
    expect(before).toHaveLength(1);
    const row = before[0];
    if (!row) throw new Error("Upload was not committed.");
    expect(row.revision).toBe(1);
    expect(row.messageCount).toBe(2);
    expect((await terminal.exec("logout", terminal.origin)).exit).toBe(0);
    await confirm(otherPage, terminal, "Approve");
    await interact(terminal, [{ send: "/share-history retry\r" }, { expect: "No queued upload" }]);
    expect(await list(otherPage)).toEqual([]);
    expect((await terminal.exec("logout", terminal.origin)).exit).toBe(0);
    await confirm(page, terminal, "Approve");
    await interact(terminal, [
      { send: "/share-history retry\r" },
      ...approve,
      { expect: "Shared 2 messages · revision 1" },
    ]);
    expect(await list(page)).toEqual(before);
    const path = `/v1/history/${row.exportId}`;
    const detail = historyDetailSchema.parse(await (await page.request.get(path)).json());
    expect(detail.messages.map((m) => m.text)).toEqual([
      "Review the subtotal\n[REDACTED]\n[REDACTED]\n[REDACTED]",
      "Calculate the discount",
    ]);
    await page.goto("/account/history");
    const input = page.getByRole("searchbox", { name: "Search history" });
    await input.fill("personal note");
    await input.press("Enter");
    await page.getByText("No matching conversations").waitFor();
    await input.fill("DISCOUNT");
    await input.press("Enter");
    await page.getByRole("link", { name: /Calculate the discount/ }).click();
    await page.getByRole("heading", { name: "Shared conversation" }).waitFor();
    await otherPage.goto(`/account/history/${row.exportId}`);
    await otherPage.getByText(/Conversation unavailable/).waitFor();
    expect((await otherPage.request.get(path)).status()).toBe(404);
    await downloadSelected(page, row.exportId);
    await loseUploadResponse(() => interrupt(terminal));
    await interact(terminal, [
      { send: "/share-history pause\r" },
      { expect: "Queued upload discarded" },
      { send: "/share-history retry\r" },
      { expect: "No queued upload" },
      { send: "/share-history 3\r" },
      ...approve,
      { expect: "Shared 1 message · revision 2" },
    ]);
    const replacement = historyDetailSchema.parse(await (await page.request.get(path)).json());
    expect(replacement.revision).toBe(2);
    expect(replacement.messages).toEqual(detail.messages.slice(1));
    await loseUploadResponse(() => interrupt(terminal));
    await page.reload();
    await page.getByText(/Revision 3/).waitFor();
    await page.getByRole("button", { name: "Delete cloud copy" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete cloud copy" }).click();
    await page.getByText("Cloud copy deleted.").waitFor();
    await interact(terminal, [
      { send: "/share-history retry\r" },
      ...approve,
      { expect: "Cloud copy deleted." },
    ]);
    expect(await list(page)).toEqual([]);
    expect((await page.request.get(path)).status()).toBe(404);
    const history = events(await terminal.execProject("account", crypto.randomUUID(), "/history"));
    expect(history.output).toMatchObject({
      type: "message",
      text: expect.stringContaining("personal note"),
    });
    await interact(terminal, [
      { send: "/export json private\r" },
      { expect: "Approve once · export" },
      { send: "y" },
      { expect: "Exported " },
    ]);
  },
);
