import { accountOriginSchema, accountSchema } from "@repo/contracts/account";
import { managedCatalogueSchema } from "@repo/contracts/models";
import { type UsageFilter, usageParams, usageReportSchema } from "@repo/contracts/usage";
import type { z } from "zod";
import type { SessionToken } from "./credentials.ts";

export function accountOrigin(value: string): string {
  const parsed = accountOriginSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error("HARNESS_URL requires an HTTPS origin or a local HTTP origin.");
  }
  return parsed.data;
}

export class RequestTimeout extends Error {
  constructor() {
    super("The Harness account service timed out.");
  }
}

export async function request(url: string, options: RequestInit): Promise<Response> {
  const timeout = AbortSignal.timeout(15_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  try {
    return await fetch(url, { ...options, redirect: "error", verbose: false, signal });
  } catch {
    if (timeout.aborted) throw new RequestTimeout();
    throw new Error(
      "Cannot reach the Harness account service. Check HARNESS_URL and your connection.",
    );
  }
}

export async function readResponse<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const data: unknown = await response.json().catch(() => null);
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error("Unexpected response from the Harness account service.");
  return parsed.data;
}

export async function currentAccount(origin: string, token: SessionToken) {
  const response = await request(`${origin}/api/me`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`Failed to verify the CLI session (HTTP ${response.status}).`);
  return readResponse(response, accountSchema);
}

export async function revokeSession(origin: string, token: SessionToken): Promise<boolean> {
  try {
    const response = await request(`${origin}/api/auth/sign-out`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    });
    return response.ok && (await currentAccount(origin, token)) === null;
  } catch {
    return false;
  }
}

export async function managedCatalogue(origin: string, token: SessionToken) {
  const response = await request(`${origin}/v1/models`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Failed to load account models (HTTP ${response.status}).`);
  return await readResponse(response, managedCatalogueSchema);
}

export async function managedUsage(
  origin: string,
  token: SessionToken,
  filter: UsageFilter,
  signal: AbortSignal,
) {
  const url = new URL("/v1/usage/report", origin);
  url.search = usageParams(filter).toString();
  const response = await request(url.href, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    signal,
  });
  if (!response.ok) throw new Error(`Failed to load account usage (HTTP ${response.status}).`);
  return readResponse(response, usageReportSchema);
}
