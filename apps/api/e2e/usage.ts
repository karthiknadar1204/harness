import { expect } from "bun:test";
import type { AccountDatabase } from "@repo/account-db";
import { finishGeneration, reserveGeneration, settleCharge } from "@repo/account-db/usage";
import { generationRequestSchema } from "@repo/contracts/generations";
import type { ModelId } from "@repo/contracts/models";
import { type UsageReport, usageReportSchema } from "@repo/contracts/usage";
import { bundledCatalogue } from "@repo/models/catalogue";
import type { Page } from "playwright";
import type { Terminal } from "./terminal.ts";

type Entry = {
  modelId: ModelId;
  purpose: "answer" | "plan";
  inputTokens: number;
  outputTokens: number;
  costUsd: string | null;
};

export async function recordUsage(db: AccountDatabase, userId: string, entry: Entry) {
  const { modelId, purpose, inputTokens, outputTokens, costUsd } = entry;
  const model = bundledCatalogue().models.find((item) => item.id === modelId);
  if (!model) throw new Error("Missing catalogue model for usage test.");
  const provider = modelId.slice(0, modelId.indexOf("/"));
  const request = generationRequestSchema.parse({
    callId: crypto.randomUUID(),
    modelId,
    mode: "ask",
    purpose,
    messages: [{ role: "user", content: "Private coding prompt" }],
    maxOutputTokens: 1024,
    tools: false,
  });
  const result = await reserveGeneration(db, {
    userId,
    request,
    provider,
    pricing: model.pricing,
    reservedUsd: "0.01",
    requestsPerMinute: 10,
    leaseMs: 120_000,
  });
  if (result.kind !== "created") throw new Error(result.kind);
  const generationId = `gen_${crypto.randomUUID()}`;
  const usage = {
    inputTokens,
    outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsd,
  };
  const finished = await finishGeneration(db, result.attempt, {
    status: "succeeded",
    provider,
    generationId,
    usage,
  });
  expect(finished).toBe(true);
  if (costUsd !== null) {
    const replay = await settleCharge(db, {
      userId,
      callId: request.callId,
      source: "gateway",
      chargeId: generationId,
      provider,
      usage,
    });
    expect(replay).toBe("duplicate");
  }
  return request.callId;
}

export async function usage(terminal: Terminal, filters: string[]) {
  const result = await terminal.capture(["usage", "--json", ...filters], terminal.origin, null);
  expect(result.stderr).toBe("");
  expect(result.exit).toBe(0);
  expect(result.stdout).not.toContain("Private coding prompt");
  return usageReportSchema.parse(JSON.parse(result.stdout));
}

export async function compareBrowser(
  page: Page,
  report: UsageReport,
  navigate: () => Promise<unknown>,
) {
  const [response] = await Promise.all([page.waitForResponse("**/v1/usage/report*"), navigate()]);
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toContain("no-store");
  expect(await response.json()).toEqual(report);
  const { calls, inputTokens, outputTokens, costUsd } = report.totals;
  const cells = page.getByRole("region", { name: "Usage totals" }).locator("dd");
  const count = calls.toLocaleString("en-US");
  const [dollars, fraction] = costUsd.split(".");
  await cells.first().filter({ hasText: count }).waitFor();
  expect(await cells.allTextContents()).toEqual([
    count,
    inputTokens.toLocaleString("en-US"),
    outputTokens.toLocaleString("en-US"),
    `$${dollars}.${(fraction ?? "").padEnd(2, "0")}`,
  ]);
  expect(await page.locator("li code").allTextContents()).toEqual(
    report.recent.map((row) => row.callId),
  );
}
