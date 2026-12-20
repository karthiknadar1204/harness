import {
  type HistoryUpload,
  historyDetailSchema,
  historyReceiptSchema,
} from "@repo/contracts/history";
import { fingerprint } from "@repo/contracts/operations";
import { currentAccount, readResponse, request } from "./api.ts";
import type { SessionToken } from "./credentials.ts";

export function historyClient(origin: string, token: SessionToken, userId: string) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/json",
    "X-Harness-Account": userId,
  };
  const url = (id: string) => `${origin}/v1/history/${id}`;
  return {
    async authorized() {
      return (await currentAccount(origin, token))?.id === userId;
    },
    async current(exportId: string, signal: AbortSignal) {
      const result = await request(url(exportId), { headers, signal });
      if (result.status === 404) return null;
      if (!result.ok)
        throw new Error("Could not verify the cloud revision. Try again when online.");
      const detail = await readResponse(result, historyDetailSchema);
      if (detail.exportId !== exportId) throw new Error("Unexpected history ID.");
      return { revision: detail.revision, contentDigest: fingerprint(detail.messages) };
    },
    async upload(data: HistoryUpload, signal: AbortSignal) {
      const result = await request(url(data.exportId), {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(data),
        signal,
      });
      if (result.status === 410) return "deleted";
      if (result.status === 401 || result.status === 403) return "signed-out";
      if (result.status === 409) return "conflict";
      if (result.status === 400 || result.status === 413) return "invalid";
      if (!result.ok) return "queued";
      const receipt = await readResponse(result, historyReceiptSchema);
      return receipt.exportId === data.exportId && receipt.revision === data.revision
        ? "confirmed"
        : "queued";
    },
  } as const;
}
