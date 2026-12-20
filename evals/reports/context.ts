import { strict as assert } from "node:assert";
import type { Trial } from "../context/run.ts";
import { tasks } from "../context/tasks.ts";
import { criteria, methods } from "../release/criteria.ts";

function distribution(values: number[]) {
  const ordered = values.toSorted((a, b) => a - b);
  const at = (n: number) => ordered[n] ?? Number.NaN;
  const i = (ordered.length - 1) / 2;
  return {
    min: at(0),
    median: (at(Math.floor(i)) + at(Math.ceil(i))) / 2,
    max: at(ordered.length - 1),
  };
}

function measurements(rows: Trial[]) {
  const verified = rows.filter((row) => row.verified).length;
  const regressions = rows.filter((row) => row.regressed).length;
  const recalls = rows.flatMap((row) => row.recalls);
  const cost = rows.reduce((total, row) => total + row.providerCostUsd, 0);
  return {
    trials: rows.length,
    verified,
    completionRate: verified / rows.length,
    regressions,
    regressionRate: regressions / rows.length,
    latencyMs: distribution(rows.map((row) => row.elapsedMs)),
    providerMs: distribution(rows.map((row) => row.providerMs)),
    inputTokens: distribution(rows.map((row) => row.inputTokens)),
    outputTokens: distribution(rows.map((row) => row.outputTokens)),
    providerCostUsd: cost,
    costPerVerifiedTaskUsd: verified ? cost / verified : null,
    recalls: recalls.length,
    wrongRecalls: recalls.filter((r) => !r.matched).length,
  };
}

export function summarize(rows: Trial[]) {
  assert.equal(rows.length, methods.length * tasks.length * criteria.trialsPerTask);
  const groups = methods.map((method) => {
    const group = rows.filter((row) => row.method === method);
    assert.equal(group.length, tasks.length * criteria.trialsPerTask);
    for (const task of tasks) {
      const matching = group.filter((row) => row.task === task.name);
      assert.equal(new Set(matching.map((row) => row.tree)).size, 1);
      assert.equal(
        new Set(matching.map((row) => JSON.stringify(row.choices))).size,
        criteria.trialsPerTask,
      );
      for (const row of matching) {
        assert.deepEqual(row.choices.toSorted(), task.alternatives.toSorted());
        assert(row.choices.includes(row.after));
        assert.equal(row.seed, 42 + row.round);
        assert.match(row.requestDigest, /^[0-9a-f]{64}$/);
        assert(row.inputTokens > 0 && row.inputTokens <= criteria.maxInputTokens);
        assert(row.outputTokens > 0 && row.outputTokens <= criteria.maxOutputTokens);
        assert(row.elapsedMs >= row.providerMs && row.providerMs > 0);
        assert(
          typeof row.verified === "boolean" &&
            typeof row.regressed === "boolean" &&
            !(row.verified && row.regressed),
        );
        assert(Number.isFinite(row.providerCostUsd) && row.providerCostUsd >= 0);
      }
      assert.deepEqual(
        matching.map((row) => row.round),
        Array.from({ length: criteria.trialsPerTask }, (_, i) => i),
      );
    }
    return group;
  });
  const measures = groups.map(measurements);
  const baseline = measures.at(0);
  const candidate = measures.at(-1);
  assert(baseline && candidate);
  const results = methods.map((method, index) => {
    const current = measures[index];
    const previous = measures[index - 1];
    const group = groups[index];
    assert(group && current);
    const comparisons = group.map((row, i) => {
      const paired = groups[index - 1]?.[i];
      if (!paired) return null;
      assert.deepEqual(
        [row.task, row.tree, row.round, row.choices],
        [paired.task, paired.tree, paired.round, paired.choices],
      );
      return {
        changed: row.after !== paired.after,
        helped: row.verified && !paired.verified,
        harmed: !row.verified && paired.verified,
        recall: row.recalls.length > 0,
      };
    });
    return {
      method,
      ...current,
      comparedWith: previous ? methods[index - 1] : null,
      delta: previous
        ? {
            verified: current.verified - previous.verified,
            regressions: current.regressions - previous.regressions,
            medianInputTokens: current.inputTokens.median - previous.inputTokens.median,
            medianLatencyMs: current.latencyMs.median - previous.latencyMs.median,
            changedEdits: comparisons.filter((row) => row?.changed).length,
            changedWithRecall: comparisons.filter((row) => row?.changed && row.recall).length,
            helped: comparisons.filter((row) => row?.helped).length,
            harmed: comparisons.filter((row) => row?.harmed).length,
          }
        : null,
    };
  });
  const blocked: string[] = [];
  if (!candidate.verified) blocked.push("no verified tasks");
  if (candidate.verified + criteria.maxVerifiedLoss < baseline.verified)
    blocked.push("verified task loss");
  if (candidate.regressions > baseline.regressions + criteria.maxAdditionalRegressions)
    blocked.push("additional regressions");
  if (
    candidate.wrongRecalls > criteria.maxWrongRecalls ||
    rows.some((r) => r.recalls.length !== (r.method === "memory" ? 1 : 0))
  )
    blocked.push("incorrect or missing recall");
  if (
    candidate.latencyMs.median >
    Math.max(
      baseline.latencyMs.median * criteria.maxMedianLatencyRatio,
      baseline.latencyMs.median + criteria.latencyToleranceMs,
    )
  )
    blocked.push("median latency regression");
  if (candidate.providerCostUsd > baseline.providerCostUsd + criteria.maxAdditionalProviderCostUsd)
    blocked.push("provider cost increase");
  return { results, blocked };
}
