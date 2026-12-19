import { expect, test } from "bun:test";
import { currentPreferenceSchema, preferenceReceiptSchema } from "../src/preferences.ts";

test("preference receipts require a completed database write and a canonical revision", () => {
  const receipt = { id: crypto.randomUUID(), status: "succeeded", attempt: 0, resultId: "1" };
  expect(preferenceReceiptSchema.parse(receipt).resultId).toBe("1");
  for (const resultId of ["0", "-1", "01", "1.5", "2147483648", null]) {
    expect(preferenceReceiptSchema.safeParse({ ...receipt, resultId }).success).toBe(false);
  }
  for (const extra of [{ attempt: 1 }, { status: "claimed" }, { userId: "other" }]) {
    expect(preferenceReceiptSchema.safeParse({ ...receipt, ...extra }).success).toBe(false);
  }
});

test("the current setting is absent or contains a model and a positive revision", () => {
  expect(currentPreferenceSchema.parse({ preference: null }).preference).toBeNull();
  const preference = { modelId: "openai/gpt-4.1-mini", revision: 1 };
  expect(currentPreferenceSchema.parse({ preference }).preference?.revision).toBe(1);
  for (const revision of [0, -1, 1.5, 2147483648]) {
    expect(
      currentPreferenceSchema.safeParse({ preference: { ...preference, revision } }).success,
    ).toBe(false);
  }
});
