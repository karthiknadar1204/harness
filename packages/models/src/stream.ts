import type { GenerationEvent } from "@repo/contracts/generations";
import type { OperationKey } from "@repo/contracts/operations";

export type Failure = Extract<GenerationEvent, { type: "error" }>["code"];
const maxStreamBytes = 4 * 1024 * 1024;
const maxFrameBytes = 128 * 1024;

export function responseType(response: Response) {
  return response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
}

async function* bytes(response: Response, type: string, limit: number) {
  const { body } = response;
  if (
    !body ||
    responseType(response) !== type ||
    Number(response.headers.get("content-length")) > limit
  ) {
    await body?.cancel();
    throw new Error("Invalid provider response.");
  }
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > limit) throw new Error("Provider response exceeded the size limit.");
    yield chunk;
  }
}

export async function readJson(response: Response): Promise<unknown> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  for await (const chunk of bytes(response, "application/json", 2 * 1024 * 1024)) {
    text += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

export async function* serverEvents(response: Response) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const buffer = Buffer.alloc(maxFrameBytes);
  let size = 0;
  let offset = 0;
  let first = true;
  let cr = false;
  let id: string | null = null;
  let data: string[] = [];
  for await (const chunk of bytes(response, "text/event-stream", maxStreamBytes)) {
    for (const byte of chunk) {
      if (cr && byte === 10) {
        cr = false;
        continue;
      }
      cr = byte === 13;
      if (++size > maxFrameBytes) throw new Error("Provider event exceeded the size limit.");
      if (!cr && byte !== 10) {
        buffer[offset++] = byte;
        continue;
      }
      const raw = decoder.decode(buffer.subarray(0, offset));
      const line = first ? raw.replace(/^\uFEFF/u, "") : raw;
      first = false;
      offset = 0;
      if (!line) {
        if (data.length) yield { id, data: data.join("\n") };
        size = 0;
        id = null;
        data = [];
        continue;
      }
      const split = line.indexOf(":");
      const field = split < 0 ? line : line.slice(0, split);
      const value = split < 0 ? "" : line.slice(split + 1).replace(/^ /, "");
      if (field === "data") data.push(value);
      if (field === "id") id = value;
    }
  }
  if (offset || data.length || id !== null) throw new Error("Provider event was interrupted.");
}

export function failure(callId: OperationKey, seq: number, code: Failure): GenerationEvent {
  return { type: "error", seq, callId, code };
}

export function rejection(status: number): Failure {
  switch (status) {
    case 400:
    case 401:
    case 403:
    case 413:
    case 422:
      return "denied";
    case 409:
      return "conflict";
    case 410:
      return "expired";
    case 429:
      return "limit";
    case 404:
    case 503:
      return "unavailable";
    default:
      return "uncertain";
  }
}

export function disconnected(signal: AbortSignal) {
  return (
    signal.aborted && (signal.reason === "disconnect" || signal.reason?.name === "TimeoutError")
  );
}

export function requireLoopbackTransport(hostname: string) {
  const env = process.env;
  if (!(env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy)) return;
  const bypass = env.no_proxy || env.NO_PROXY;
  if (!bypass?.split(/[,\s]+/).includes(hostname))
    throw new Error("Disable proxying for local model connections.");
}

export function requireToken(value: string) {
  if (typeof value !== "string" || !/^[!-~]{1,8192}$/.test(value))
    throw new Error("Invalid provider credential.");
}
