import { expect } from "bun:test";
import type { Page } from "playwright";
import type { Terminal } from "./terminal.ts";

export async function confirm(page: Page, terminal: Terminal, action: "Approve" | "Deny") {
  const { code, child, stderr } = await terminal.login();
  try {
    const prefilled = action === "Approve";
    await page.goto(prefilled ? `/device?user_code=${code}` : "/device");
    const input = page.getByLabel("Device code");
    await input.waitFor();
    if (prefilled) expect(await input.inputValue()).toBe(code);
    else await input.fill(code.toLowerCase());
    await page.getByRole("button", { name: "Review code" }).click();
    const review = page.getByRole("heading", { name: "Confirm your device" });
    const alert = page.locator("#device-error");
    await review.or(alert).first().waitFor();
    if (await alert.isVisible())
      throw new Error(`Device review failed. ${await alert.innerText()}`);
    expect(await page.locator("code").allTextContents()).toContain(code);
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
