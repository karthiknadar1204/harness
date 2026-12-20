import type { Database } from "bun:sqlite";
import type { Usage } from "@repo/contracts/generations";
import type { Catalogue, Model } from "@repo/contracts/models";
import type { OperationKey } from "@repo/contracts/operations";
import { assessmentUsage } from "@repo/learning";
import { type Connection, conversationUsage } from "@repo/session";

const labels = { managed: "Managed", direct: "Personal key", local: "Local" };
const precision = 18;

function amount(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return BigInt((whole ?? "0") + fraction.padEnd(precision, "0"));
}

function usd(value: bigint) {
  const digits = value.toString().padStart(precision + 1, "0");
  const fraction = digits.slice(-precision).replace(/0+$/, "");
  return `$${digits.slice(0, -precision)}${fraction ? `.${fraction}` : ""} USD`;
}

function estimate(usage: Usage | null, pricing: Model["pricing"] | undefined) {
  if (!pricing || usage?.inputTokens == null || usage.outputTokens === null) return null;
  const { input, output } = pricing;
  const cached = usage.cacheReadTokens ?? 0;
  const rate = pricing.input_cache_read ?? input;
  if (
    !input ||
    !output ||
    !rate ||
    cached > usage.inputTokens ||
    usage.cacheWriteTokens ||
    pricing.varies_by_provider ||
    pricing.regional ||
    pricing.long_context ||
    pricing.input_tiers ||
    pricing.output_tiers ||
    pricing.input_cache_read_tiers ||
    [input, output, rate].some((value) => (value.split(".")[1]?.length ?? 0) > precision)
  )
    return null;
  return (
    BigInt(usage.inputTokens - cached) * amount(input) +
    BigInt(cached) * amount(rate) +
    BigInt(usage.outputTokens) * amount(output)
  );
}

function emptyTotals() {
  return {
    calls: 0,
    input: 0,
    output: 0,
    missing: 0,
    unknown: 0,
    pending: 0,
    estimates: 0,
    estimated: 0n,
    actual: 0n,
  };
}

function summary(connection: Connection, row: ReturnType<typeof emptyTotals>) {
  const fields = [
    labels[connection],
    `${row.calls} ${row.calls === 1 ? "call" : "calls"}`,
    `${row.input} in / ${row.output} out`,
  ];
  if (row.missing) fields.push(`${row.missing} missing token counts`);
  if (row.calls > row.estimates + row.unknown + row.pending)
    fields.push(`${usd(row.actual)} recorded`);
  if (row.estimates) fields.push(`${usd(row.estimated)} estimated at current catalogue rates`);
  if (row.pending) fields.push(`${row.pending} pending`);
  if (row.unknown)
    fields.push(`${row.unknown} ${connection === "managed" ? "with unknown cost" : "unpriced"}`);
  return fields.join(" · ");
}

function* calls(db: Database, conversationId: string) {
  for (const row of conversationUsage(db, conversationId)) {
    yield {
      ...row,
      review: false,
      unconfirmed: row.status === "failed" && row.lastSeq <= 1 && !row.generationId && !row.usage,
    };
  }
  for (const row of assessmentUsage(db, conversationId)) {
    yield {
      ...row,
      review: true,
      unconfirmed: row.status === "failed" && !row.usage,
      usage: row.usage ?? null,
      connection: row.provider,
      purpose: "learning",
      activity: "learning",
      createdAt: row.updatedAt,
    };
  }
}

type Candidate = { callId: OperationKey; review: boolean; updatedAt: number; settled: boolean };

export function pendingUsage(db: Database, conversationId: string) {
  const pending: Candidate[] = [];
  for (const row of calls(db, conversationId)) {
    if (row.connection !== "managed" || row.unconfirmed || !row.callId || row.status === "started")
      continue;
    const settled = row.usage?.costUsd != null;
    if (settled && row.provider !== "vercel") continue;
    pending.unshift({ callId: row.callId, review: row.review, updatedAt: row.updatedAt, settled });
    pending.sort((a, b) => Number(a.settled) - Number(b.settled) || a.updatedAt - b.updatedAt);
    if (pending.length > 10) pending.pop();
  }
  return pending;
}

export function conversationReport(db: Database, conversationId: string, catalogue: Catalogue) {
  const prices = new Map(catalogue.models.map((model) => [model.id, model.pricing]));
  const totals = new Map<Connection, ReturnType<typeof emptyTotals>>();
  const recent: { at: number; line: string }[] = [];
  for (const row of calls(db, conversationId)) {
    const { usage, connection, modelId, callId, status } = row;
    const total = totals.get(connection) ?? emptyTotals();
    totals.set(connection, total);
    total.calls++;
    total.input += usage?.inputTokens ?? 0;
    total.output += usage?.outputTokens ?? 0;
    if (usage?.inputTokens == null || usage.outputTokens === null) total.missing++;

    const actual = usage?.costUsd ?? null;
    const estimated =
      actual === null && connection === "direct" ? estimate(usage, prices.get(modelId)) : null;
    let cost = "cost unknown";
    if (actual !== null) {
      total.actual += amount(actual);
      cost = `$${actual} USD`;
    } else if (estimated !== null) {
      total.estimates++;
      total.estimated += estimated;
      cost = `${usd(estimated)} estimated`;
    } else if (connection === "managed" && !row.unconfirmed) {
      total.pending++;
      cost = "cost pending";
    } else total.unknown++;

    if (recent.length === 8 && row.createdAt <= (recent.at(-1)?.at ?? 0)) continue;
    const source = row.provider === connection ? connection : `${connection} · ${row.provider}`;
    const activity = row.activity === row.purpose ? "" : ` · ${row.activity}`;
    recent.push({
      at: row.createdAt,
      line: `${source} · ${modelId} · ${row.purpose} · ${status}${activity} · ${usage?.inputTokens ?? "?"} in / ${usage?.outputTokens ?? "?"} out · ${cost} · ${callId ?? "ID unavailable"}`,
    });
    recent.sort((a, b) => b.at - a.at);
    if (recent.length > 8) recent.pop();
  }
  if (!recent.length) return "No usage in this conversation.";
  return [
    "Current conversation",
    ...Array.from(totals, ([connection, total]) => summary(connection, total)),
    "Recent model calls",
    ...recent.map((row) => row.line),
  ].join("\n");
}
