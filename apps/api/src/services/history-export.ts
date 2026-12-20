import type { HistoryDetail, HistoryDownload } from "@repo/contracts/history";

export function exportHistory(detail: HistoryDetail, { format, messageIds }: HistoryDownload) {
  const selected = messageIds ? new Set(messageIds) : null;
  const messages = selected
    ? detail.messages.filter((entry) => selected.has(entry.id))
    : detail.messages;
  if (selected && selected.size !== messages.length) return null;
  const filename = `harness-${detail.exportId}-r${detail.revision}.${format}`;
  if (format === "json") {
    return {
      filename,
      type: "application/json",
      content: `${JSON.stringify({ ...detail, messages }, null, 2)}\n`,
    };
  }
  const content = [
    "# Harness conversation",
    "",
    `Export ${detail.exportId} · Revision ${detail.revision} · ${detail.updatedAt}`,
    "",
    ...messages.flatMap(({ role, text }, index) => [
      `## ${index + 1} · ${role}`,
      "",
      text.replace(/^/gm, "    "),
      "",
    ]),
  ].join("\n");
  return { filename, type: "text/markdown", content };
}
