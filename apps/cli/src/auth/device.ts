import { setTimeout as delay } from "node:timers/promises";
import { cliClientId } from "@repo/contracts/account";
import { z } from "zod";
import { RequestTimeout, readResponse, request } from "./api.ts";
import { type SessionToken, sessionToken } from "./credentials.ts";

const seconds = z.int().positive().max(86_400);
const challenge = z.object({
  device_code: z.string().min(1),
  user_code: z.string().regex(/^[a-zA-Z0-9-]{1,191}$/),
  verification_uri: z.string(),
  expires_in: seconds,
  interval: seconds.default(5),
});
const grant = z.object({ token_type: z.literal("Bearer"), access_token: sessionToken });
const failure = z.object({ error: z.string() });

function post(url: string, body: Record<string, string>, signal: AbortSignal) {
  return request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: cliClientId, ...body }),
    signal,
  });
}

function expired() {
  return new Error("Device code expired. Run harness login again.");
}

async function poll(
  origin: string,
  device: z.infer<typeof challenge>,
  signal: AbortSignal,
): Promise<SessionToken> {
  let interval = device.interval;
  while (true) {
    await delay(interval * 1000, undefined, { signal });
    let response: Response;
    try {
      response = await post(
        `${origin}/api/auth/device/token`,
        {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: device.device_code,
        },
        signal,
      );
    } catch (error) {
      if (!(error instanceof RequestTimeout)) throw error;
      interval = Math.min(interval * 2, device.expires_in);
      continue;
    }
    if (response.ok) return (await readResponse(response, grant)).access_token;
    if (response.status === 429) {
      const retry = response.headers.get("retry-after") ?? response.headers.get("x-retry-after");
      const secondsToWait = seconds.safeParse(Number(retry));
      interval = Math.max(interval + 5, secondsToWait.success ? secondsToWait.data : 0);
      continue;
    }
    const { error } = await readResponse(response, failure);
    switch (error) {
      case "authorization_pending":
        continue;
      case "slow_down":
        interval += 5;
        continue;
      case "access_denied":
        throw new Error("Device authorization denied.");
      case "expired_token":
        throw expired();
      default:
        throw new Error("Device authorization failed. Run harness login again.");
    }
  }
}

export async function authorizeDevice(origin: string): Promise<SessionToken> {
  const cancellation = new AbortController();
  const cancel = () => cancellation.abort();
  process.once("SIGINT", cancel);
  try {
    const response = await post(`${origin}/api/auth/device/code`, {}, cancellation.signal);
    if (!response.ok) throw new Error(`Failed to start device login (HTTP ${response.status}).`);
    const device = await readResponse(response, challenge);
    if (device.verification_uri !== `${origin}/device`) {
      throw new Error("Unexpected device verification URL. Check HARNESS_URL.");
    }
    process.stdout.write(
      `Open ${device.verification_uri}\nEnter code: ${device.user_code}\nWaiting for approval...\n`,
    );
    const expiry = AbortSignal.timeout(device.expires_in * 1000);
    const signal = AbortSignal.any([cancellation.signal, expiry]);
    return await poll(origin, device, signal).catch((error) => {
      if (expiry.aborted) throw expired();
      throw error;
    });
  } catch (error) {
    if (cancellation.signal.aborted) throw new Error("Login cancelled.");
    throw error;
  } finally {
    process.off("SIGINT", cancel);
  }
}
