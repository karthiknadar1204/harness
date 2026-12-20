import type { HistoryDetail, HistoryDownload } from "@repo/contracts/history";

export type HistoryAction = "delete" | HistoryDownload["format"];
export type HistoryResult =
  | "stale"
  | "missing"
  | "expired"
  | "deleted"
  | "deleteFailed"
  | "downloadFailed"
  | "downloaded";

type Context = {
  accountId: string;
  data: HistoryDetail;
  signal: AbortSignal;
};

function conflict(response: Response) {
  if (response.status === 401 || response.status === 403) return "expired";
  if (response.status === 404 || response.status === 410) return "missing";
  if (response.status === 409) return "stale";
  return null;
}

export async function remove({
  data,
  accountId,
  signal,
}: Context): Promise<HistoryResult> {
  const response = await fetch(
    `/v1/history/${data.exportId}?revision=${data.revision}`,
    {
      method: "DELETE",
      headers: { "X-Harness-Account": accountId },
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal,
    },
  );
  if (response.status === 204) return "deleted";
  return conflict(response) ?? "deleteFailed";
}

export async function download(
  { data, accountId, signal }: Context,
  format: HistoryDownload["format"],
  selected: Set<string>,
): Promise<HistoryResult> {
  const { exportId, revision, messages } = data;
  const payload: HistoryDownload = {
    revision,
    format,
    messageIds: messages.filter((m) => selected.has(m.id)).map((m) => m.id),
  };
  const response = await fetch(`/v1/history/${exportId}/download`, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "X-Harness-Account": accountId,
    },
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok) return conflict(response) ?? "downloadFailed";
  const mime = format === "json" ? "application/json" : "text/markdown";
  if (response.headers.get("Content-Type")?.split(";")[0] !== mime)
    return "downloadFailed";
  const file = await response.blob();
  signal.throwIfAborted();
  const anchor = document.createElement("a");
  const url = URL.createObjectURL(file);
  anchor.href = url;
  anchor.download = `harness-${exportId}-r${revision}.${format}`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return "downloaded";
}
