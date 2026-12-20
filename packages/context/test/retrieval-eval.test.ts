import { expect, test } from "bun:test";
import { benchmark, tasks } from "../../../evals/retrieval/benchmark.ts";
import { caller, definition, testPath } from "../../../evals/retrieval/fixture.ts";

test("a clean checkout yields stable ranked evidence and a verifiable repair using fresh reads", async () => {
  const report = await benchmark("small");
  expect(report.baseline).toEqual({ exit: 1, uppercase: true, lowercase: false, delivery: true });
  expect(report.results).toHaveLength(tasks.length);
  for (const { exact, map } of report.results) {
    expect(exact.top5).toContain(definition);
    expect(exact.top5).toContain(caller);
    expect(map.cold.top5.length).toBeLessThanOrEqual(5);
    expect(map.cold.top5).toContain(definition);
    expect(map.cold.top5).toContain(caller);
    expect(map.cold.top5).toContain(testPath);
    expect(map.cold.missing).toEqual([]);
    expect(map.cold.precisionAt5).toBe(report.expected.length / 5);
    expect(map.fix.contributed).toEqual(report.expected);
    expect(map.warm.top5).toEqual(map.cold.top5);
    expect(map.cold.scanned).toBe(report.files);
    expect(map.cold.parsed).toBeGreaterThan(0);
    expect(map.warm.parsed).toBe(0);
    expect(map.warm.estimatedInputTokens).toBe(map.cold.estimatedInputTokens);
    expect(map.cold.estimatedInputTokens).toBeGreaterThan(0);
    expect(map.cold.estimatedInputTokens).toBeLessThanOrEqual(report.tokenLimit);
    expect(map.cold.recallAt5).toBeGreaterThanOrEqual(exact.recallAt5);
    for (const result of [exact, map]) {
      expect(result.fix).toMatchObject({
        verified: true,
        changed: definition,
        result: { exit: 0, uppercase: true, lowercase: true, delivery: true },
      });
      expect(result.fix.contributed).toContain(definition);
      expect(result.fix.contributed).toContain(caller);
    }
  }
}, 20000);
