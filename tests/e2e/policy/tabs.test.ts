import { expect } from "bun:test";
import { confirm } from "../../../apps/api/e2e/device.ts";
import { deviceTest } from "../../../apps/api/e2e/fixture.ts";
import { events } from "../../../apps/api/e2e/terminal.ts";
import { historyListSchema } from "../../../packages/contracts/src/history.ts";

deviceTest(
  "a concurrent CLI replacement invalidates both a pending browser deletion and another tab's download",
  async ({ page, otherPage, terminal }) => {
    await confirm(page, terminal, "Approve");
    const before = "Review the first draft";
    const after = "This replacement is private";
    for (const prompt of [before, after]) {
      const saved = await terminal.execProject("account", crypto.randomUUID(), prompt);
      expect(events(saved).outcome).toBe("unavailable");
    }
    async function share(revision: number) {
      const result = await terminal.interact([
        { send: `/share-history ${revision}\r` },
        { expect: "Approve once · share-history" },
        { send: "y" },
        { expect: `Shared 1 message · revision ${revision}` },
      ]);
      expect(result.stderr).toBe("");
      expect(result.exit).toBe(0);
    }
    await share(1);
    const { items } = historyListSchema.parse(await (await page.request.get("/v1/history")).json());
    const [row] = items;
    if (!row) throw new Error("Missing initial revision.");
    const path = `/account/history/${row.exportId}`;
    await page.goto(path);
    const popup = page.waitForEvent("popup");
    await page.evaluate("void window.open(location.href, '_blank')");
    const second = await popup;
    const tabs = [page, second];
    await Promise.all(tabs.map((tab) => tab.getByText(before, { exact: true }).waitFor()));
    const remove = { name: "Delete cloud copy", exact: true };
    await page.getByRole("button", remove).click();
    await page.getByRole("dialog").waitFor();
    await share(2);
    const [deletion, download] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === "DELETE" && r.url().includes(row.exportId),
      ),
      second.waitForResponse((r) => r.url().endsWith(`/${row.exportId}/download`)),
      page.getByRole("dialog").getByRole("button", remove).click(),
      second.getByRole("button", { name: "Download JSON" }).click(),
    ]);
    expect([deletion.status(), download.status()]).toEqual([409, 409]);
    await Promise.all(
      tabs.map(async (tab) => {
        await tab.getByText(/The shared messages changed/).waitFor();
        expect(await tab.locator("body").innerText()).not.toContain(after);
        await tab.getByRole("button", { name: "Reload conversation" }).click();
        await tab.getByText(after, { exact: true }).waitFor();
        expect(await tab.locator("body").innerText()).not.toContain(before);
      }),
    );
    await otherPage.goto(path);
    await otherPage.getByText(/Conversation unavailable/).waitFor();
    expect(await otherPage.locator("body").innerText()).not.toContain(after);
  },
);
