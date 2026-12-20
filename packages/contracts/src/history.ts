import { z } from "zod";
import { filterSecrets } from "./secrets.ts";

export const historyPageSize = 20;
export const historyBodyBytes = 262144;
export const historyMessageLimit = 100;
export const historyIdSchema = z.uuid();
export const messageIdSchema = z.string().regex(/^[a-f0-9]{32}$/);
export const historyRevisionSchema = z.int().positive().max(2147483647);

const hidden = /[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|[^\P{Cc}\n\t]/u;
const absolutePath =
  /(?:^|[\s"'`(=:[<>,*_|~{]|(?:^|\s)-{1,2}[a-z]+)(?:\/[^\s/]|[a-z]:[\\/]|\\\\[^\s\\]|~\/)|(?:^|[\s"'`(=[<>,*_|~{])\/{2,}[^/\s]|file:\/\//iu;
const privateBlock =
  /^(?:[ \t]*(?:diff --git |@@ [-+]|--- (?:a\/|\/dev\/null)|\+\+\+ (?:b\/|\/dev\/null)|```(?:diff|patch)\b|\*\*\* Begin Patch|<(?:tool_result|tool_call|system|review_packet)\b))/imu;

export function redactHistoryText(text: string) {
  if (privateBlock.test(text)) return "[REDACTED]";
  return filterSecrets(text)
    .split("\n")
    .map((line) => (hidden.test(line) || absolutePath.test(line) ? "[REDACTED]" : line))
    .join("\n");
}

const text = z
  .string()
  .min(1)
  .max(65536)
  .refine((s) => s.trim().length > 0 && redactHistoryText(s) === s);
export const historyMessageSchema = z.strictObject({
  id: messageIdSchema,
  role: z.enum(["user", "assistant"]),
  text,
});
export type HistoryMessage = z.infer<typeof historyMessageSchema>;

const messages = z
  .array(historyMessageSchema)
  .min(1)
  .max(historyMessageLimit)
  .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length);
export const historyReceiptSchema = z.strictObject({
  exportId: historyIdSchema,
  revision: historyRevisionSchema,
});
export type HistoryReceipt = z.infer<typeof historyReceiptSchema>;
const payload = historyReceiptSchema.extend({ messages });
export const historyUploadSchema = payload.refine(
  (upload) => new TextEncoder().encode(JSON.stringify(upload)).byteLength <= historyBodyBytes,
);
export type HistoryUpload = z.infer<typeof historyUploadSchema>;
export const historyDetailSchema = payload.extend({ updatedAt: z.iso.datetime() });
export type HistoryDetail = z.infer<typeof historyDetailSchema>;
export const historySummarySchema = historyReceiptSchema.extend({
  updatedAt: z.iso.datetime(),
  preview: z.string().max(240),
  messageCount: z.int().positive().max(historyMessageLimit),
});
export type HistorySummary = z.infer<typeof historySummarySchema>;
export const historyListSchema = z.strictObject({
  items: z.array(historySummarySchema).max(historyPageSize),
  nextOffset: z.int().nonnegative().nullable(),
});
export type HistoryList = z.infer<typeof historyListSchema>;
export const historyQuerySchema = z.strictObject({
  q: z
    .string()
    .trim()
    .max(120)
    .refine((s) => !hidden.test(s) && !s.includes("\n") && !s.includes("\t"))
    .optional(),
  offset: z
    .string()
    .regex(/^(0|[1-9]\d{0,8})$/)
    .transform(Number)
    .optional(),
});
export const historyDownloadSchema = z.strictObject({
  revision: historyRevisionSchema,
  format: z.enum(["md", "json"]),
  messageIds: z
    .array(messageIdSchema)
    .min(1)
    .max(historyMessageLimit)
    .refine((ids) => new Set(ids).size === ids.length)
    .optional(),
});
export type HistoryDownload = z.infer<typeof historyDownloadSchema>;
