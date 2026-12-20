import {
  type GenerationRequest,
  generationRequestSchema,
  inspectionFormats,
} from "../../packages/contracts/src/generations.ts";
import { fingerprint } from "../../packages/contracts/src/operations.ts";
import { chatEvents } from "../../packages/models/src/adapters/chat.ts";
import { localProvider } from "../../packages/models/src/adapters/local.ts";
import { requireLoopbackTransport } from "../../packages/models/src/stream.ts";
import { criteria } from "../release/criteria.ts";

export class ProviderUnavailable extends Error {}

export function connection() {
  const { HARNESS_TEST_LOCAL_MODEL: modelId, HARNESS_TEST_LOCAL_URL: endpoint } = process.env;
  if (!endpoint || !modelId?.startsWith("local/"))
    throw new ProviderUnavailable("A local model is required.");
  localProvider(endpoint);
  const url = new URL("/v1/chat/completions", endpoint);
  requireLoopbackTransport(url.hostname);
  return { url, modelId };
}

export async function choose(
  server: ReturnType<typeof connection>,
  messages: GenerationRequest["messages"],
  before: string,
  choices: string[],
  seed: number,
  signal: AbortSignal,
) {
  const { url, modelId } = server;
  const request = generationRequestSchema.parse({
    callId: crypto.randomUUID(),
    modelId,
    mode: "code",
    purpose: "context",
    tools: false,
    maxOutputTokens: criteria.maxOutputTokens,
    messages,
    format: "code",
  });
  const path = "subject.ts";
  const allowed = choices.map((after) =>
    JSON.stringify({
      result: {
        answer: "Replace the expression.",
        references: [{ path, start: 1, end: 3 }],
        edits: [{ path, before, after }],
      },
    }),
  );
  const body = JSON.stringify({
    model: modelId.slice(6),
    messages: request.messages,
    stream: true,
    stream_options: { include_usage: true },
    cache_prompt: false,
    temperature: 0,
    seed,
    max_tokens: request.maxOutputTokens,
    grammar: `root ::= ${allowed.map((c) => JSON.stringify(c)).join(" | ")}`,
  });
  const start = performance.now();
  try {
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body,
      signal,
    }).catch(() => {
      throw new ProviderUnavailable("Local provider connection failed.");
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ProviderUnavailable(`Inference HTTP ${response.status}`);
    }
    let text = "";
    for await (const event of chatEvents(response, request)) {
      if (event.type === "error") throw new ProviderUnavailable(event.code);
      if (event.type === "text") text += event.text;
      if (event.type !== "finish") continue;
      const { inputTokens, outputTokens } = event.usage;
      if (!inputTokens || !outputTokens)
        throw new ProviderUnavailable("Missing provider token receipt.");
      if (inputTokens > criteria.maxInputTokens || outputTokens > criteria.maxOutputTokens)
        throw new RangeError("Provider exceeded task budget.");
      if (event.reason !== "stop" || !allowed.includes(text))
        throw new Error("Invalid edit selection.");
      const [edit] = inspectionFormats.code.parse(JSON.parse(text)).result.edits;
      if (!edit) throw new Error("No edit.");
      return {
        after: edit.after,
        seed,
        requestDigest: fingerprint(body),
        inputTokens,
        outputTokens,
        providerMs: performance.now() - start,
      };
    }
    throw new ProviderUnavailable("Stream interrupted.");
  } catch (error) {
    if (error instanceof TypeError || signal.aborted)
      throw new ProviderUnavailable("Local provider connection failed.");
    throw error;
  }
}
