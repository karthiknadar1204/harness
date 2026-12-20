import { expect, test } from "bun:test";
import { usageFilterSchema, usageParams, usagePurpose, usageRange } from "../src/usage.ts";

test("UTC reports include both endpoints and default to 30 days ending on the selected day", () => {
  const now = new Date("2024-03-01T01:30:00+03:00");
  expect(usageRange({}, now)).toEqual({ from: "2024-01-31", to: "2024-02-29" });
  expect(usageRange({ to: "2024-01-01" }, now).from).toBe("2023-12-03");
  const leapYear = { from: "2024-01-01", to: "2024-12-31" };
  expect(usageRange(leapYear, now)).toEqual(leapYear);
  expect(() => usageRange({ ...leapYear, to: "2025-01-01" }, now)).toThrow();
  expect(() => usageRange({ from: "2024-03-01" }, now)).toThrow();
  expect(() => usageRange({ to: "2023-02-29" }, now)).toThrow();
});

test("usage filters round trip without accepting owner overrides", () => {
  const input = { model: "openai/gpt-4.1", purpose: "delegation" } as const;
  expect(Object.fromEntries(usageParams(input))).toEqual(input);
  expect(usageFilterSchema.safeParse({ ...input, userId: "foreign" }).success).toBe(false);
});

test("historical request keys identify reviews and delegated calls", () => {
  const hash = "a".repeat(64);
  expect(usagePurpose(`review-${hash}`, "answer")).toBe("learning");
  expect(usagePurpose(`delegate-${hash}`, "context")).toBe("delegation");
  expect(usagePurpose("summary-fix", "answer")).toBe("coding");
  expect(usagePurpose(`delegate-${hash}`, "answer")).toBe("coding");
  expect(usagePurpose("ordinary", "context")).toBe("coding");
  expect(usagePurpose("ordinary", "plan")).toBe("plan");
});
