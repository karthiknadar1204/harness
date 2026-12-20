import { expect } from "bun:test";
import type { Page } from "playwright";

export async function checkPublicSite(page: Page) {
  const viewport = page.viewportSize();
  const link = (name: string) => page.getByRole("link", { name, exact: true });
  const demo = page.getByRole("group", { name: "CLI demo" });
  const button = (name: string) => demo.getByRole("button", { name, exact: true });
  const fits = () =>
    page.evaluate<boolean>("document.documentElement.scrollWidth <= window.innerWidth");
  try {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto("/");
    await link("My account").waitFor();
    await page.keyboard.press("Tab");
    expect(
      await link("Skip to content").evaluate((node) => node === node.ownerDocument.activeElement),
    ).toBe(true);
    await page.keyboard.press("Enter");
    expect(
      await page.getByRole("main").evaluate((node) => node === node.ownerDocument.activeElement),
    ).toBe(true);
    expect(await link("Shared history").getAttribute("href")).toBe("/account/history");
    expect(await link("Devices").getAttribute("href")).toBe("/account/devices");
    expect(await link("Usage").getAttribute("href")).toBe("/account/usage");

    await button("Review").click();
    await page.getByText("Review the change before approving it.").waitFor();
    expect(await fits()).toBe(true);
    await button("Replay").click();
    await button("Pause").click();
    expect(await button("Find").getAttribute("aria-pressed")).toBe("true");

    await link("Install Harness").click();
    const shell = page.locator("pre");
    await page.getByRole("radio", { name: "Linux" }).check();
    expect(await shell.textContent()).toContain("install -Dm755");
    await page.keyboard.press("ArrowLeft");
    await page.getByRole("button", { name: "Copy macOS install commands" }).waitFor();
    expect(await shell.textContent()).toContain("install -m 755");
    expect(await fits()).toBe(true);

    await link("Privacy").click();
    await page.waitForURL("**/#privacy");
    await page.getByText("/share-history", { exact: true }).waitFor();
  } finally {
    if (viewport) await page.setViewportSize(viewport);
  }
  await page.goto("/");
  await link("My account").waitFor();
}
