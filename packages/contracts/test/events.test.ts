import { expect, test } from "bun:test";
import { commandEventsSchema, commandInputSchema } from "../src/events.ts";

test("a command has one versioned, ordered result tied to one request", () => {
  const base = { version: 1, requestId: "cli-42" };
  const start = { ...base, type: "started", command: "mode", sequence: 1 };
  const message = { ...base, type: "message", text: "Mode set to Plan.", sequence: 2 };
  const finish = { ...base, type: "finished", sequence: 3, outcome: "success", exitCode: 0 };
  expect(commandEventsSchema.safeParse([start, message, finish]).success).toBe(true);
  for (const candidate of [
    [start, message],
    [start, message, finish, finish],
    [message, start, finish],
    [start, { ...message, version: 2 }, finish],
    [start, { ...message, requestId: "other" }, finish],
    [start, message, { ...finish, exitCode: 3 }],
    [start, { ...message, text: "x".repeat(65537) }, finish],
  ])
    expect(commandEventsSchema.safeParse(candidate).success).toBe(false);
});

test("the shared command boundary accepts multiline Unicode and rejects invalid input", () => {
  expect(commandInputSchema.parse("Check\n你好 🧪")).toBe("Check\n你好 🧪");
  for (const invalid of ["", "   ", "a\0b", "a".repeat(65537)])
    expect(commandInputSchema.safeParse(invalid).success).toBe(false);
});
