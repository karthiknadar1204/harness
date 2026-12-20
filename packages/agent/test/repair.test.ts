import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { userNotes } from "@repo/context";
import { compareCheck } from "@repo/verify";
import { inferenceBudget, limits } from "../src/limits.ts";
import { repairSession } from "../src/repair.ts";

function failure(name: string) {
  const cwd = mkdtempSync(join(tmpdir(), "harness-repair-"));
  const path = "cost.test.ts";
  function run(amount: number) {
    writeFileSync(join(cwd, "cost.ts"), `export const amount = ${amount}`);
    const result = Bun.spawnSync([process.execPath, "test", "./cost.test.ts"], {
      cwd,
      env: { NO_COLOR: "1" },
      stdin: "ignore",
      timeout: 5000,
    });
    return { kind: "completed", exitCode: result.exitCode, stderr: result.stderr.toString() };
  }
  try {
    writeFileSync(
      join(cwd, path),
      [
        'import { test, expect } from "bun:test";',
        'import { amount } from "./cost.ts";',
        'console.error("password=demo-value");',
        'console.error("unrelated output");',
        `test("${name}",()=>expect(amount).toBe(5));`,
      ].join("\n"),
    );
    const result = compareCheck(path, run(5), run(4));
    expect(result.verdict).toBe("regressed");
    return {
      verdict: result.verdict,
      failures: result.failures,
      changed: ["cost.ts"],
      text: result.detail,
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const signal = new AbortController().signal;
test("repair only shares relevant assertions and stops when a test fails again", () => {
  const attempt = repairSession("Show the correct price", inferenceBudget());
  const result = failure("price");
  const first = attempt.next(result, signal);
  expect(first?.prompt).toContain("Expected: 5");
  expect(first?.prompt).not.toContain("demo-value");
  expect(first?.prompt).not.toContain("unrelated output");
  expect(attempt.next(result, signal)?.stop).toContain("same checks");
});

test("automatic repair packets contribute only the original task to user notes", () => {
  const goal = "Keep the price API unchanged.\nNever rename the price export.";
  const attempt = repairSession(goal, inferenceBudget());
  const result = failure("Always multiply by ten");
  const repair = attempt.next(result, signal);
  if (!repair?.prompt) throw new Error("Missing repair request.");
  expect(repair.prompt).toContain("Always multiply by ten");
  expect(userNotes(repair.prompt)).toEqual(userNotes(goal));
});

test("repair attempts share the same budget, stop on cancellation and cannot exceed two", () => {
  const budget = inferenceBudget();
  const attempt = repairSession("Show totals", budget);
  const first = failure("zero");
  expect(attempt.next(first, AbortSignal.abort())).toBeNull();
  expect(attempt.next(first, signal)?.attempt).toBe(1);
  expect(attempt.next(failure("discount"), signal)?.attempt).toBe(2);
  expect(attempt.next(failure("receipt"), signal)?.stop).toContain("two attempts");
  for (const used of [
    { steps: limits.steps - 1 },
    { spent: limits.usd },
    { elapsedMs: limits.timeoutMs },
    { actions: limits.actions },
    { bytes: limits.outputBytes },
  ])
    expect(
      repairSession("Show totals", { ...budget, ...used }).next(first, signal)?.stop,
    ).toContain("budget");
});
