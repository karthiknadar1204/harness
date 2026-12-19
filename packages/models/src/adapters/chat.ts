import {
  type GenerationEvent,
  type GenerationRequest,
  generationRequestSchema,
  type Usage,
} from "@repo/contracts/generations";
import { z } from "zod";
import type { ModelProvider } from "../provider.ts";
import {
  disconnected,
  failure,
  rejection,
  requireLoopbackTransport,
  serverEvents,
} from "../stream.ts";

type Connection = { kind: "local"; origin: string } | { kind: "direct"; apiKey: string };
const count = z.int().nonnegative();
const counts = z.object({
  prompt_tokens: count,
  completion_tokens: count,
  prompt_tokens_details: z.object({ cached_tokens: count.nullish() }).nullish(),
  completion_tokens_details: z.object({ reasoning_tokens: count.nullish() }).nullish(),
});
const chunk = z.object({
  id: z
    .string()
    .max(256)
    .regex(/^[^\p{C}\s]*$/u)
    .nullish(),
  choices: z
    .array(
      z.object({
        index: z.literal(0).optional(),
        delta: z.object({
          content: z
            .string()
            .max(65536)
            .refine((text) => text.isWellFormed() && !text.includes("\0"))
            .nullish(),
          tool_calls: z.array(z.never()).nullish(),
          function_call: z.null().optional(),
        }),
        finish_reason: z.enum(["stop", "length", "content_filter"]).nullish(),
      }),
    )
    .max(1),
  usage: counts.nullish(),
});

function totals(value: z.infer<typeof counts> | null): Usage {
  return {
    inputTokens: value?.prompt_tokens ?? null,
    outputTokens: value?.completion_tokens ?? null,
    cacheReadTokens: value?.prompt_tokens_details?.cached_tokens ?? null,
    reasoningTokens: value?.completion_tokens_details?.reasoning_tokens ?? null,
    cacheWriteTokens: null,
    costUsd: null,
  };
}

export async function* chatEvents(
  response: Response,
  { callId }: GenerationRequest,
): AsyncGenerator<GenerationEvent> {
  let seq = 1;
  yield { type: "start", callId, seq };
  let usage: z.infer<typeof counts> | null = null;
  let reason: "stop" | "length" | null = null;
  let generationId: string | null = null;
  for await (const frame of serverEvents(response)) {
    if (frame.data === "[DONE]") {
      if (!reason) throw new Error("No completion reason.");
      yield { type: "finish", callId, seq: ++seq, reason, usage: totals(usage) };
      return;
    }
    const item = chunk.parse(JSON.parse(frame.data));
    if (item.id) {
      if (generationId && generationId !== item.id) throw new Error("Provider request changed.");
      if (!generationId) {
        generationId = item.id;
        yield { type: "provider", callId, seq: ++seq, generationId };
      }
    }
    if (item.usage) usage = item.usage;
    const choice = item.choices[0];
    if (!choice) continue;
    if (reason) throw new Error("Unexpected completion data.");
    if (choice.delta.content)
      yield { type: "text", callId, seq: ++seq, text: choice.delta.content };
    if (choice.finish_reason === "content_filter") {
      yield failure(callId, ++seq, "denied");
      return;
    }
    if (choice.finish_reason) reason = choice.finish_reason;
  }
  throw new Error("Incomplete provider response.");
}

export function chatProvider(connection: Connection): ModelProvider {
  return {
    kind: connection.kind,
    async status() {
      return null;
    },
    async usage() {
      return [];
    },
    async *stream(request, signal) {
      const input = generationRequestSchema.parse(request);
      const { callId, modelId, messages, maxOutputTokens } = input;
      const prefix = connection.kind === "local" ? "local/" : "openai/";
      if (input.tools || !modelId.startsWith(prefix)) {
        yield failure(callId, 1, "denied");
        return;
      }
      const base = connection.kind === "local" ? connection.origin : "https://api.openai.com";
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
      let seq = 0;
      let sent = false;
      try {
        if (connection.kind === "local") requireLoopbackTransport(new URL(base).hostname);
        deadline.throwIfAborted();
        sent = true;
        const response = await fetch(`${base}/v1/chat/completions`, {
          method: "POST",
          redirect: "error",
          keepalive: false,
          credentials: "omit",
          verbose: false,
          signal: deadline,
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            ...(connection.kind === "direct"
              ? { authorization: `Bearer ${connection.apiKey}` }
              : {}),
          },
          body: JSON.stringify({
            model: modelId.slice(prefix.length),
            messages,
            stream: true,
            stream_options: { include_usage: true },
            ...(connection.kind === "direct"
              ? { max_completion_tokens: maxOutputTokens, store: false }
              : { max_tokens: maxOutputTokens }),
          }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          yield failure(callId, 1, rejection(response.status));
          return;
        }
        for await (const event of chatEvents(response, input)) {
          deadline.throwIfAborted();
          seq = event.seq;
          yield event;
        }
      } catch {
        if (signal.aborted && !disconnected(signal)) yield failure(callId, seq + 1, "cancelled");
        else
          yield failure(
            callId,
            seq + 1,
            sent || disconnected(signal) ? "uncertain" : "unavailable",
          );
      }
    },
  };
}
