import { expect, test } from "bun:test";
import {
  historyDownloadSchema,
  historyQuerySchema,
  historyUploadSchema,
  redactHistoryText,
} from "../src/history.ts";

const message = {
  id: "a".repeat(32),
  role: "user" as const,
  text: "Explain this snippet.\nconst total = 8;",
};
const payload = { exportId: crypto.randomUUID(), revision: 1, messages: [message] };

test("only visible user and assistant messages with unique opaque IDs are accepted", () => {
  expect(historyUploadSchema.parse(payload)).toEqual(payload);
  for (const extra of [
    { project: "private" },
    { revision: 0 },
    { messages: [] },
    { messages: [message, message] },
    { messages: [{ ...message, role: "tool" }] },
    { messages: [{ ...message, role: "system" }] },
    { messages: [{ ...message, prompt: "hidden" }] },
    { messages: [{ ...message, text: "   " }] },
    { messages: [{ ...message, text: "abc".repeat(22000) }] },
    {
      messages: [
        { ...message, text: "一".repeat(61000) },
        { ...message, id: "b".repeat(32), text: "二".repeat(61000) },
      ],
    },
  ])
    expect(historyUploadSchema.safeParse({ ...payload, ...extra }).success).toBe(false);
});

test("sensitive, hidden and patch content cannot bypass the same upload checks from another client", () => {
  for (const text of [
    "API_KEY=private",
    "token: abc",
    "Bearer sensitive",
    "Authorization: Basic secret",
    "vck_abcdefghijklmnop",
    "-----BEGIN PRIVATE KEY-----\nprivate",
    "See /Users/dev/notes",
    "gcc -I/Users/dev/include",
    "--prefix/opt/private",
    "[internal](/tmp/report)",
    "**/Users/dev/work**",
    "_/etc/config_",
    "at (/tmp/notes:8)",
    "C:\\Users\\test\\project",
    "\\\\host\\share",
    "file:///etc/passwd",
    "look\u202e at this",
    "hi\u200bthere",
    "hi\uFE0Fthere",
    "text\u001b[31m",
    "\ud800",
    "a\u0000b",
    "diff --git a/a b/a\n+raw",
    "<tool_result>private</tool_result>",
  ]) {
    const upload = (text: string) =>
      historyUploadSchema.safeParse({ ...payload, messages: [{ ...message, text }] });
    expect(upload(text).success).toBe(false);
    const safe = redactHistoryText(text);
    expect(safe).toContain("[REDACTED]");
    expect(upload(safe).success).toBe(true);
  }
  const link = "[read more](https://example.org/public)";
  expect(redactHistoryText(link)).toBe(link);
  expect(redactHistoryText("before\npassword=hidden\nafter")).toBe("before\n[REDACTED]\nafter");
});

test("search and export reject unrelated fields, duplicate IDs and empty selections", () => {
  expect(historyQuerySchema.parse({ q: "  subtotal ", offset: "20" })).toEqual({
    q: "subtotal",
    offset: 20,
  });
  expect(historyQuerySchema.safeParse({ userId: "someone" }).success).toBe(false);
  const selection = { revision: 2, format: "md" as const };
  expect(historyDownloadSchema.parse(selection)).toEqual(selection);
  for (const messageIds of [[], [message.id, message.id], ["wrong"]])
    expect(historyDownloadSchema.safeParse({ ...selection, messageIds }).success).toBe(false);
});
