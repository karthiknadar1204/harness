import type { Catalogue } from "@repo/contracts/models";
import { normalizeCatalogue } from "./normalize.ts";

const gateway = "https://ai-gateway.vercel.sh/v1/models";
const maxResponseBytes = 4 * 1024 * 1024;
const timeoutMs = 10_000;

async function readFeed(response: Response): Promise<unknown> {
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(`The model catalogue returned HTTP ${response.status}.`);
  }
  if (!response.body) throw new Error("Empty model catalogue response.");
  if (Number(response.headers.get("content-length")) > maxResponseBytes) {
    await response.body.cancel();
    throw new Error("The model catalogue exceeded the download limit.");
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxResponseBytes)
      throw new Error("The model catalogue exceeded the download limit.");
    text += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

export async function requestCatalogue(url: string, signal: AbortSignal): Promise<Catalogue> {
  const fetchedAt = Date.now();
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      credentials: "omit",
      redirect: "error",
      signal,
      verbose: false,
    });
    const raw = await readFeed(response);
    signal.throwIfAborted();
    return normalizeCatalogue(raw, fetchedAt);
  } catch (error) {
    if (signal.aborted) throw new Error("Model catalogue request timed out.");
    throw new Error("Could not download a valid Vercel model catalogue.", { cause: error });
  }
}

export function fetchCatalogue() {
  return requestCatalogue(gateway, AbortSignal.timeout(timeoutMs));
}
