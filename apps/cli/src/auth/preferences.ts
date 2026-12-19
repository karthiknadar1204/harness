import type { ModelId } from "@repo/contracts/models";
import type { OperationKey } from "@repo/contracts/operations";
import { currentPreferenceSchema, preferenceReceiptSchema } from "@repo/contracts/preferences";
import { z } from "zod";
import { readResponse, request } from "./api.ts";
import type { SessionToken } from "./credentials.ts";

async function rejected(response: Response, code: string, message: string) {
  await readResponse(response, z.strictObject({ error: z.literal(code) }));
  return { kind: "rejected" as const, message };
}

const revoked = "The CLI session expired or was revoked. Run harness login.";

export function preferenceClient(origin: string, token: SessionToken) {
  const url = `${origin}/v1/model-preferences`;
  const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
  async function getPreference() {
    const response = await request(url, { headers });
    if (response.status === 401) throw new Error(revoked);
    if (response.status !== 200)
      throw new Error(`Failed to read account preference (HTTP ${response.status}).`);
    return (await readResponse(response, currentPreferenceSchema)).preference;
  }

  async function setPreference(modelId: ModelId, key: OperationKey) {
    const response = await request(url, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify({ modelId }),
    });
    switch (response.status) {
      case 200:
      case 201:
        return {
          kind: "saved" as const,
          receipt: await readResponse(response, preferenceReceiptSchema),
          replayed: response.status === 200,
        };
      case 401:
        throw new Error(revoked);
      case 403:
        return rejected(
          response,
          "model_restricted",
          "Model restricted for this account. Run harness models --account.",
        );
      case 409:
        return rejected(
          response,
          "idempotency_conflict",
          "Request ID conflict. This key was used for different input.",
        );
      case 410:
        return { kind: "expired" as const };
      case 422:
        return rejected(
          response,
          "model_unavailable",
          "Model unavailable. Run harness models --account.",
        );
      default:
        throw new Error(`Failed to confirm account preference (HTTP ${response.status}).`);
    }
  }
  return { getPreference, setPreference };
}
