import {
  type GenerationRequest,
  maxInputBytes,
  maxOutputTokens,
} from "@repo/contracts/generations";

export type ContextManifestEntry = { source: string; tokens: number };
type Message = GenerationRequest["messages"][number];
export type Item = Message & { source: string };

const framingTokens = 256;
const perMessageTokens = 32;

export function contextBudget(contextWindow: number, outputTokens: number) {
  if (
    !Number.isSafeInteger(contextWindow) ||
    contextWindow < 1 ||
    !Number.isSafeInteger(outputTokens) ||
    outputTokens < 1 ||
    outputTokens > maxOutputTokens
  )
    throw new RangeError("Invalid context limits.");

  const margin = Math.ceil(contextWindow / 10);
  let remaining = Math.min(maxInputBytes, contextWindow - outputTokens - margin) - framingTokens;
  let slots = 48;
  function reserve(...items: Item[]) {
    const tokens = items.reduce((n, item) => n + estimate(item), 0);
    if (tokens > remaining || items.length > slots) return false;
    remaining -= tokens;
    slots -= items.length;
    return true;
  }
  return { reserve };
}

export function estimate(item: Message) {
  return Buffer.byteLength(item.content) + perMessageTokens;
}

export function assemble(items: Item[]) {
  const messages: GenerationRequest["messages"] = [];
  const manifest: ContextManifestEntry[] = [];
  for (const { source, ...message } of items) {
    messages.push(message);
    manifest.push({
      source,
      tokens: estimate(message) + (messages.length === 1 ? framingTokens : 0),
    });
  }
  return { messages, manifest };
}
