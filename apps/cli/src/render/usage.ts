import type { UsageFilter, UsageReport, UsageTotals } from "@repo/contracts/usage";

function totals(row: UsageTotals) {
  return [
    `${row.calls} ${row.calls === 1 ? "call" : "calls"}`,
    `${row.inputTokens} in / ${row.outputTokens} out`,
    `${row.settled} settled ($${row.costUsd} USD)`,
    `${row.pending} pending ($${row.reservedUsd} USD estimated)`,
    `${row.reconciled} reconciled ($${row.adjustmentUsd} USD included)`,
    ...(row.unknownTokens ? [`${row.unknownTokens} missing token counts`] : []),
  ].join(" · ");
}

export function accountSummary(report: UsageReport) {
  return [
    `Managed account · ${report.from} through ${report.to} UTC`,
    totals(report.totals),
    `Settled tokens · ${report.totals.cacheReadTokens} cache read / ${report.totals.cacheWriteTokens} cache write / ${report.totals.reasoningTokens} reasoning`,
  ].join("\n");
}

export function accountReport(report: UsageReport, filter: UsageFilter) {
  const lines = [accountSummary(report)];
  if (filter.model) lines.push(`Model · ${filter.model}`);
  if (filter.purpose) lines.push(`Purpose · ${filter.purpose}`);
  if (!report.totals.calls) return [...lines, "No managed calls in this range."].join("\n");
  lines.push(
    "",
    "By day (UTC)",
    ...report.byDay.map((row) => `${row.day} · ${totals(row)}`),
    "",
    "By model",
    ...report.byModel.map((row) => `${row.modelId} · ${totals(row)}`),
    "",
    "By purpose",
    ...report.byPurpose.map((row) => `${row.purpose} · ${totals(row)}`),
    "",
    "Recent requests",
  );
  for (const row of report.recent) {
    const cost =
      row.costUsd !== null
        ? `$${row.costUsd} USD${row.reconciled ? " (reconciled)" : ""}`
        : row.reservedUsd !== null
          ? `pending ($${row.reservedUsd} USD estimated)`
          : "pending";
    lines.push(
      `${row.createdAt} · ${row.modelId} · ${row.purpose} · ${row.status} · ${row.inputTokens ?? "?"} in / ${row.outputTokens ?? "?"} out · ${cost} · ${row.callId}`,
    );
  }
  return lines.join("\n");
}
