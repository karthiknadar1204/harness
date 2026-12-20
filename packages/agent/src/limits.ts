import type { Usage } from "@repo/contracts/generations";
import type { Model } from "@repo/contracts/models";

export const limits = {
  steps: 6,
  actions: 16,
  timeoutMs: 120_000,
  window: 24_576,
  outputTokens: 1536,
  outputBytes: 32_768,
  usd: 0.1,
} as const;
export const promptLimits = { window: limits.window, outputTokens: 1024 } as const;

export function inferenceBudget() {
  return { steps: 0, actions: 0, bytes: 0, spent: 0, elapsedMs: 0 };
}
export type InferenceBudget = ReturnType<typeof inferenceBudget>;

function money(amount: string) {
  const [whole, fraction = ""] = amount.split(".");
  return BigInt((whole ?? "0") + fraction.padEnd(18, "0"));
}
export function totalUsage(calls: Usage[]): Usage {
  function sum(key: Exclude<keyof Usage, "costUsd">) {
    let n = 0;
    for (const item of calls) {
      const count = item[key];
      if (count === null) return null;
      n += count;
    }
    return n;
  }
  const cost = calls.reduce<bigint | null>(
    (n, item) => (n === null || item.costUsd === null ? null : n + money(item.costUsd)),
    0n,
  );
  const digits = cost?.toString().padStart(19, "0");
  return {
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    cacheReadTokens: sum("cacheReadTokens"),
    cacheWriteTokens: sum("cacheWriteTokens"),
    reasoningTokens: sum("reasoningTokens"),
    costUsd: digits ? `${digits.slice(0, -18)}.${digits.slice(-18)}` : null,
  };
}
export function reserveCost(model: Model | null, input: number, output: number) {
  if (!model) return 0;
  const { pricing } = model;
  if (
    !pricing.input ||
    !pricing.output ||
    pricing.input_tiers?.length ||
    pricing.output_tiers?.length ||
    pricing.varies_by_provider ||
    pricing.regional ||
    pricing.long_context
  )
    return Infinity;
  return (
    input *
      Math.max(
        Number(pricing.input),
        Number(pricing.input_cache_read ?? 0),
        Number(pricing.input_cache_write ?? 0),
      ) +
    output * Number(pricing.output)
  );
}
