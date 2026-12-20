import { createGateway, GatewayError } from "@ai-sdk/gateway";
import type { GenerationRequest, Usage } from "@repo/contracts/generations";
import { inspectionFormats, usageSchema } from "@repo/contracts/generations";
import { fingerprint } from "@repo/contracts/operations";
import { type LanguageModelUsage, Output, streamText, wrapLanguageModel } from "ai";
import { z } from "zod";
import { headerGenerationId, openGatewayStream } from "./gateway-rate-limit.ts";

export const managedModel = "openai/gpt-5-mini";
export const managedProvider = "azure";
const minimumReviewTokens = 1024;

const metadataSchema = z.object({
  generationId: z.string().optional(),
  cost: z.unknown().optional(),
});
export const gatewayId = z.string().regex(/^gen[_-][a-zA-Z0-9_-]{1,250}$/);
const decimalFormat = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumFractionDigits: 18,
});

function dollarAmount(raw: unknown) {
  const amount =
    typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? decimalFormat.format(raw) : raw;
  const parsed = usageSchema.shape.costUsd.safeParse(amount);
  return parsed.success ? parsed.data : null;
}

function metering(usage: LanguageModelUsage, cost: unknown): Usage {
  return usageSchema.parse({
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    cacheReadTokens: usage.inputTokenDetails.cacheReadTokens ?? null,
    cacheWriteTokens: usage.inputTokenDetails.cacheWriteTokens ?? null,
    reasoningTokens: usage.outputTokenDetails.reasoningTokens ?? null,
    costUsd: dollarAmount(cost),
  });
}

export const gatewayFetch = Object.assign(
  (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    fetch(url, {
      ...init,
      keepalive: false,
      redirect: "error",
      signal: init?.signal ?? AbortSignal.timeout(5_000),
    }),
  { preconnect: fetch.preconnect },
);

export function managedGateway(apiKey: string) {
  return createGateway({ apiKey, fetch: gatewayFetch });
}
export type ManagedGateway = ReturnType<typeof managedGateway>;

export class GatewayRejection extends Error {
  constructor(readonly code: "provider_rate_limit" | "denied") {
    super("Gateway declined the request.");
  }
}

export function gatewaySession({ id, attempt }: { id: string; attempt: number }) {
  return fingerprint({ id, attempt });
}

type GatewayCall = {
  sessionId: string;
  gateway: ManagedGateway;
  request: GenerationRequest;
  signal: AbortSignal;
  identify: (id: string) => Promise<void>;
  text: (value: string) => void;
};

export async function streamGateway({
  gateway,
  request,
  sessionId,
  signal,
  identify,
  text,
}: GatewayCall) {
  let id: string | null = null;
  let cost: unknown;
  let rejection: GatewayRejection | undefined;
  async function remember(candidate: unknown) {
    const generation = gatewayId.safeParse(candidate);
    if (!generation.success || id === generation.data) return;
    if (id) throw new Error("Gateway generation changed.");
    await identify(generation.data);
    id = generation.data;
  }
  const model = wrapLanguageModel({
    model: gateway(request.modelId),
    middleware: {
      async wrapStream({ doStream }) {
        let response: Awaited<ReturnType<typeof doStream>>;
        try {
          response = await openGatewayStream(doStream, signal);
        } catch (error) {
          if (GatewayError.isInstance(error)) {
            await remember(error.generationId);
            await remember(headerGenerationId(error));
            if (error.statusCode === 429) rejection = new GatewayRejection("provider_rate_limit");
            else if ([400, 401, 403, 404, 422].includes(error.statusCode))
              rejection = new GatewayRejection("denied");
          }
          throw error;
        }
        await remember(response.response?.headers?.["x-generation-id"]);
        type Part = typeof response.stream extends ReadableStream<infer Item> ? Item : never;
        const tracker = new TransformStream<Part, Part>({
          async transform(chunk, controller) {
            const metadata = metadataSchema.safeParse(
              chunk.type === "error"
                ? chunk.error
                : "providerMetadata" in chunk
                  ? chunk.providerMetadata?.gateway
                  : undefined,
            );
            if (metadata.success && metadata.data.cost !== undefined) cost = metadata.data.cost;
            const candidate =
              metadata.data?.generationId ??
              (chunk.type === "response-metadata" ? chunk.id : undefined);
            if (candidate) await remember(candidate);
            if (chunk.type === "error") throw new Error("Gateway reported an error.");
            controller.enqueue(chunk);
          },
        });
        return { ...response, stream: response.stream.pipeThrough(tracker) };
      },
    },
  });
  const instructions = request.messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const result = streamText({
    model,
    ...(instructions ? { instructions } : {}),
    messages: request.messages
      .filter((m) => m.role !== "system")
      .map((m) =>
        m.role === "assistant"
          ? { role: "assistant", content: m.content }
          : { role: "user", content: m.content },
      ),
    ...(request.format
      ? {
          output: Output.object({
            name: "repository_inspection",
            schema: inspectionFormats[request.format],
          }),
        }
      : {}),
    maxRetries: 0,
    streamRetries: 0,
    maxOutputTokens: request.maxOutputTokens,
    providerOptions: {
      gateway: { order: [managedProvider], only: [managedProvider], sessionId },
      openai: {
        reasoningEffort:
          request.format === "review" && request.maxOutputTokens >= minimumReviewTokens
            ? "low"
            : "minimal",
        store: false,
      },
    },
    abortSignal: signal,
    onError: () => undefined,
  });
  for await (const event of result.fullStream) {
    if (rejection) throw rejection;
    if (event.type === "error" || event.type === "abort")
      throw new Error("Gateway stream interrupted.");
    if (event.type === "text-delta" && event.text) text(event.text);
    if (event.type === "finish") {
      if (event.finishReason !== "length" && event.finishReason !== "stop")
        throw new Error("Unexpected completion.");
      return {
        reason: event.finishReason,
        usage: metering(event.totalUsage, id ? cost : null),
      } as const;
    }
  }
  throw new Error("Incomplete generation.");
}

export function gatewayInputTokens(prompt: number, cached: number, created: number) {
  return prompt + cached + created;
}

export async function gatewayUsage(gateway: ManagedGateway, generationId: string) {
  const info = await gateway.getGenerationInfo({ id: generationId });
  if (
    info.id !== generationId ||
    info.model !== managedModel ||
    info.providerName.toLowerCase() !== managedProvider
  )
    return null;
  return usageSchema.parse({
    inputTokens: gatewayInputTokens(info.promptTokens, info.cachedTokens, info.cacheCreationTokens),
    outputTokens: info.completionTokens,
    reasoningTokens: info.reasoningTokens,
    cacheReadTokens: info.cachedTokens,
    cacheWriteTokens: info.cacheCreationTokens,
    costUsd: dollarAmount(info.gatewayCost ?? info.totalCost),
  });
}
