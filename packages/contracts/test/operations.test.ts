import { expect, test } from "bun:test";
import { fingerprint, operationKeySchema, turnIntentSchema } from "../src/operations.ts";

test("equivalent JSON produces one fingerprint while ordered inputs stay distinct", () => {
  const snapshot = { model: "one", tools: ["a", "b"] };
  const key = fingerprint({ prompt: "fix", snapshot });
  expect(fingerprint({ snapshot: { tools: ["a", "b"], model: "one" }, prompt: "fix" })).toBe(key);
  expect(fingerprint({ prompt: "fix ", snapshot })).not.toBe(key);
  expect(fingerprint({ prompt: "fix", snapshot: { ...snapshot, tools: ["b", "a"] } })).not.toBe(
    key,
  );
  expect(() => fingerprint({ cost: Number.NaN })).toThrow();
  expect(() => fingerprint({ field: undefined })).toThrow();
  expect(() => fingerprint(new Date())).toThrow();
  expect(fingerprint(JSON.parse('{"__proto__":1}'))).not.toBe(fingerprint({}));
});

test("keys are bounded and safe for HTTP headers and local persistence", () => {
  for (const value of ["", " ", "a\nb", "x".repeat(129), "outside/dir"]) {
    expect(operationKeySchema.safeParse(value).success).toBe(false);
  }
  expect(operationKeySchema.safeParse("job-42:1").success).toBe(true);
});

test("turn intent excludes credentials and requires a valid parent for task continuations", () => {
  const intent = { prompt: "explain", mode: "ask", taskId: null, conversationId: null };
  expect(turnIntentSchema.safeParse(intent).success).toBe(true);
  expect(turnIntentSchema.safeParse({ ...intent, token: "secret" }).success).toBe(false);
  expect(turnIntentSchema.safeParse({ ...intent, taskId: crypto.randomUUID() }).success).toBe(
    false,
  );
  expect(turnIntentSchema.safeParse({ ...intent, prompt: "  " }).success).toBe(false);
});
