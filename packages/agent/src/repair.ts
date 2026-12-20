import { fingerprint } from "@repo/contracts/operations";
import { repairPrompt } from "@repo/contracts/repair";
import { filterSecrets } from "@repo/policy";
import type { VerificationResult } from "@repo/verify";
import { type InferenceBudget, limits } from "./limits.ts";

const maxRepairs = 2;

export function repairSession(goal: string, budget: InferenceBudget) {
  const seen = new Set<string>();
  function next(result: VerificationResult, signal: AbortSignal) {
    if (signal.aborted || result.verdict !== "regressed" || !result.failures.length) return null;
    const failures = result.failures.map(({ path, name, diagnostic }) => ({
      path,
      name: filterSecrets(name),
      diagnostic: filterSecrets(diagnostic),
    }));
    const signature = fingerprint(
      failures.map(({ path, name }) => JSON.stringify([path, name])).sort(),
    );
    if (seen.has(signature))
      return { stop: "Repair stopped. The same checks failed again." } as const;
    if (seen.size >= maxRepairs) return { stop: "Repair stopped after two attempts." } as const;
    if (
      budget.steps + 2 > limits.steps ||
      budget.actions >= limits.actions ||
      budget.spent >= limits.usd ||
      budget.bytes >= limits.outputBytes ||
      budget.elapsedMs >= limits.timeoutMs
    )
      return { stop: "Repair stopped. The remaining inference budget is insufficient." } as const;
    seen.add(signature);
    const evidence = JSON.stringify({
      changed: result.changed.slice(0, 8),
      newFailures: failures.slice(0, 3),
    });
    if (Buffer.byteLength(evidence) > 4096)
      return { stop: "Repair stopped. Failure details exceed the evidence budget." } as const;
    const prompt = repairPrompt(goal, evidence);
    return { attempt: seen.size, evidence, prompt } as const;
  }
  return { next };
}
