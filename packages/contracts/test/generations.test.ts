import { expect, test } from "bun:test";
import { generationEventSchema, generationRequestSchema, usageSchema } from "../src/generations.ts";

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
