import { expect, test } from "bun:test";
import {
  editSchema,
  editsSchema,
  generationEventSchema,
  generationRequestSchema,
  inspectionFormats,
  inspectionOverhead,
  usageSchema,
} from "../src/generations.ts";

test("model requests bound total encoded input, accepted roles and the output allowance", () => {
  const request = {
    callId: "a",
    modelId: "openai/gpt-5-mini",
    mode: "ask",
    purpose: "answer",
    messages: [{ role: "user", content: "hello" }],
    maxOutputTokens: 256,
    tools: false,
  };
  expect(generationRequestSchema.parse(request)).toMatchObject(request);
  for (const format of ["code", "code-or-inspect"]) {
    expect(generationRequestSchema.safeParse({ ...request, mode: "code", format }).success).toBe(
      true,
    );
    for (const mode of ["ask", "plan"])
      expect(generationRequestSchema.safeParse({ ...request, mode, format }).success).toBe(false);
  }
  for (const extra of [
    { maxOutputTokens: 4097 },
    { modelId: "wrong" },
    { apiKey: "not accepted" },
    { messages: [{ role: "system", content: "policy" }] },
    { messages: [{ role: "user", content: "😀".repeat(16385) }] },
  ]) {
    expect(generationRequestSchema.safeParse({ ...request, ...extra }).success).toBe(false);
  }
});

test("exact replacements enforce UTF-8 byte limits and reject ambiguous proposal shapes", () => {
  const edit = { path: "src/price.ts", before: "value * 2", after: "value * 3" };
  expect(editSchema.parse({ ...edit, after: "" }).after).toBe("");
  for (const change of [
    { path: "" },
    { path: "é".repeat(513) },
    { before: "" },
    { before: "x".repeat(4097) },
    { after: "🙂".repeat(1025) },
    { after: "binary\0data" },
    { after: "\ud800" },
    { after: edit.before },
    { replaceAll: true },
  ])
    expect(editSchema.safeParse({ ...edit, ...change }).success).toBe(false);
  expect(editsSchema.safeParse(Array(9).fill(edit)).success).toBe(false);
  const large = { ...edit, before: "a".repeat(4096), after: "b".repeat(4096) };
  expect(editsSchema.safeParse([large, large]).success).toBe(true);
  expect(editsSchema.safeParse([large, large, edit]).success).toBe(false);
  expect(inspectionOverhead("code-or-inspect")).toBeGreaterThan(inspectionOverhead("inspect"));
  expect(inspectionOverhead("code")).toBeGreaterThan(inspectionOverhead("answer"));
});
test("stream receipts distinguish zero, missing costs, invalid token counts and partial tools", () => {
  const usage = {
    inputTokens: 12,
    outputTokens: 4,
    cacheReadTokens: 0,
    cacheWriteTokens: null,
    reasoningTokens: null,
    costUsd: null,
  };
  for (const costUsd of [null, "0", "0.000000002"])
    expect(usageSchema.parse({ ...usage, costUsd }).costUsd).toBe(costUsd);
  for (const extra of [{ inputTokens: -1 }, { costUsd: "1e9" }, { costUsd: -1 }])
    expect(usageSchema.safeParse({ ...usage, ...extra }).success).toBe(false);
  const event = { seq: 1, callId: "a", type: "tool", id: "t1", name: "read" };
  expect(generationEventSchema.safeParse(event).success).toBe(false);
  expect(
    generationEventSchema.safeParse({ ...event, input: { path: "src/file.ts" } }).success,
  ).toBe(true);
});

test("structured inspection paths match workspace-relative reads and root listings", () => {
  const read = { tool: "read", path: "package.json", start: 1, end: 200 };
  const listing = { tool: "list", path: "." };
  for (const format of ["inspect", "review-or-inspect", "code-or-inspect"] as const) {
    const schema = inspectionFormats[format];
    expect(schema.safeParse({ result: { actions: [listing, read] } }).success).toBe(true);
    for (const path of ["/package.json", "./package.json", "../src/x", "a/../x", "C:\\src\\x"]) {
      expect(schema.safeParse({ result: { actions: [{ ...read, path }] } }).success).toBe(false);
    }
  }
});

test("structured inspection requests admit bounded read-only proposals and answers at the appropriate stage", () => {
  const read = { tool: "read", path: "src/cart.js", start: 1, end: 20 };
  const inspect = { result: { actions: [read] } };
  const answer = {
    result: { answer: "Totals use cents.", references: [{ path: read.path, start: 1, end: 3 }] },
  };
  expect(inspectionFormats.inspect.safeParse(inspect).success).toBe(true);
  expect(inspectionFormats.inspect.safeParse(answer).success).toBe(false);
  expect(inspectionFormats.answer.safeParse(inspect).success).toBe(false);
  expect(inspectionFormats.answer.safeParse(answer).success).toBe(true);
  expect(inspectionFormats.decide.safeParse(answer).success).toBe(true);
  expect(inspectionFormats.decide.safeParse(inspect).success).toBe(true);
  for (const actions of [
    [{ tool: "create", path: "test", text: "bad" }],
    [{ tool: "run" }],
    [],
    Array(5).fill(read),
  ])
    expect(inspectionFormats.decide.safeParse({ result: { actions } }).success).toBe(false);
  expect(inspectionOverhead("decide")).toBeGreaterThan(inspectionOverhead("inspect"));
});
