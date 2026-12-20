import { setTimeout as delay } from "node:timers/promises";
import { GatewayError } from "@ai-sdk/gateway";
import { APICallError } from "ai";

const backoffMs = [3_000, 12_000, 48_000];
const retryWindowMs = 65_000;

export function headerGenerationId(error: GatewayError) {
  if (APICallError.isInstance(error.cause)) return error.cause.responseHeaders?.["x-generation-id"];
}

function retryAfter(value: string | undefined, fallback: number) {
  if (!value) return fallback;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  const date = Date.parse(value);
  return Number.isFinite(date) && new Date(date).toUTCString() === value
    ? Math.max(0, date - Date.now())
    : fallback;
}

export async function openGatewayStream<T>(open: () => PromiseLike<T>, signal: AbortSignal) {
  const deadline = performance.now() + retryWindowMs;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await open();
    } catch (error) {
      const fallback = backoffMs[attempt];
      if (
        fallback === undefined ||
        !GatewayError.isInstance(error) ||
        error.statusCode !== 429 ||
        !APICallError.isInstance(error.cause) ||
        error.cause.statusCode !== 429 ||
        error.generationId ||
        headerGenerationId(error)
      )
        throw error;
      const wait = Math.max(
        250,
        retryAfter(error.cause.responseHeaders?.["retry-after"], fallback),
      );
      if (performance.now() + wait > deadline) throw error;
      try {
        await delay(wait, undefined, { signal });
      } catch {
        throw error;
      }
      if (signal.aborted || performance.now() > deadline) throw error;
    }
  }
}
