import { accountOriginSchema } from "@repo/contracts/account";
import {
  type GenerationEvent,
  type GenerationRequest,
  type GenerationStatus,
  generationEventSchema,
  generationRequestSchema,
  generationStatusSchema,
  usageResponseSchema,
} from "@repo/contracts/generations";
import { fingerprint, type OperationKey, operationKeySchema } from "@repo/contracts/operations";
import type { ManagedProvider } from "../provider.ts";
import {
  disconnected,
  failure,
  readJson,
  rejection,
  requireLoopbackTransport,
  requireToken,
  responseType,
  serverEvents,
} from "../stream.ts";

type Resume = { callId: OperationKey; afterSeq: number; digest: string | undefined };

export async function* managedEvents(response: Response, callId: OperationKey, afterSeq: number) {
  let last = afterSeq;
  for await (const frame of serverEvents(response)) {
    const parsed = generationEventSchema.safeParse(JSON.parse(frame.data));
    if (!parsed.success) throw new Error("Invalid generation event.");
    const event = parsed.data;
    if (event.callId !== callId || frame.id !== String(event.seq) || event.seq !== last + 1)
      throw new Error("Unordered generation event.");
    if (event.type !== "error" && (last === 0) !== (event.type === "start"))
      throw new Error("Invalid generation start.");
    last = event.seq;
    yield event;
    if (event.type === "finish" || event.type === "error") return;
  }
  throw new Error("Generation stream was interrupted.");
}

function receiptCode(status: GenerationStatus | null) {
  if (status?.status === "cancelled" || status?.status === "failed") return status.status;
  return "uncertain";
}

export function managedProvider(origin: string, token: string): ManagedProvider {
  const base = accountOriginSchema.parse(origin);
  const { hostname } = new URL(base);
  requireToken(token);

  function request(path: string, options: RequestInit) {
    if (["localhost", "127.0.0.1", "[::1]"].includes(hostname)) requireLoopbackTransport(hostname);
    return fetch(`${base}/v1/${path}`, {
      ...options,
      credentials: "omit",
      redirect: "error",
      keepalive: false,
      verbose: false,
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...options.headers },
    });
  }
  async function lookup(callId: OperationKey, signal: AbortSignal, digest: string | undefined) {
    operationKeySchema.parse(callId);
    try {
      const response = await request(`generations/${callId}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        headers: digest ? { "X-Request-Digest": digest } : {},
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 404) return null;
        throw new Error();
      }
      const status = generationStatusSchema.parse(await readJson(response));
      if (status.callId !== callId) throw new Error();
      return status;
    } catch {
      throw new Error("Cannot confirm the generation status.");
    }
  }

  async function cancel(callId: OperationKey, digest: string | undefined) {
    try {
      const response = await request(`generations/${callId}`, {
        method: "DELETE",
        headers: digest ? { "X-Request-Digest": digest } : {},
        signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel();
    } catch {
      return;
    }
  }

  async function* receive(
    { callId, afterSeq, digest }: Resume,
    input: GenerationRequest | null,
    signal: AbortSignal,
  ): AsyncGenerator<GenerationEvent> {
    operationKeySchema.parse(callId);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || afterSeq >= Number.MAX_SAFE_INTEGER)
      throw new Error("Invalid generation position.");
    if (digest !== undefined && !/^[a-f0-9]{64}$/.test(digest))
      throw new Error("Invalid request digest.");
    let seq = afterSeq;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
    if (signal.aborted) {
      yield failure(callId, seq + 1, disconnected(signal) ? "uncertain" : "cancelled");
      return;
    }
    if (input?.modelId.startsWith("local/")) {
      yield failure(callId, seq + 1, "denied");
      return;
    }
    let terminal = false;
    try {
      for (let attempt = 0; attempt < 2 && !deadline.aborted; attempt++) {
        const dispatch = attempt === 0 && input;
        try {
          const response = await request(
            dispatch ? "generations" : `generations/${callId}/stream`,
            {
              signal: deadline,
              ...(dispatch ? { method: "POST", body: JSON.stringify(dispatch) } : {}),
              headers: {
                accept: "text/event-stream, application/json",
                ...(digest ? { "X-Request-Digest": digest } : {}),
                ...(dispatch
                  ? { "content-type": "application/json", "Idempotency-Key": callId }
                  : { "Last-Event-ID": String(seq) }),
              },
            },
          );
          if (!response.ok) {
            await response.body?.cancel();
            const code = rejection(response.status);
            if (!dispatch && code !== "conflict" && code !== "expired") break;
            if (code === "uncertain") continue;
            terminal = true;
            yield failure(callId, seq + 1, code);
            return;
          }
          if (responseType(response) === "application/json") {
            const status = generationStatusSchema.parse(await readJson(response));
            if (status.callId !== callId) throw new Error();
            terminal = true;
            yield failure(callId, seq + 1, receiptCode(status));
            return;
          }
          for await (const event of managedEvents(response, callId, seq)) {
            deadline.throwIfAborted();
            seq = event.seq;
            terminal = event.type === "finish" || event.type === "error";
            yield event;
            if (terminal) return;
          }
        } catch {
          if (terminal) return;
        }
      }
      if (!deadline.aborted) {
        const status = await lookup(callId, deadline, digest).catch(() => null);
        if (!deadline.aborted) {
          terminal = true;
          yield failure(callId, seq + 1, receiptCode(status));
          return;
        }
      }
    } finally {
      if (!terminal && signal.aborted && !disconnected(signal)) await cancel(callId, digest);
    }
    yield failure(
      callId,
      seq + 1,
      signal.aborted && !disconnected(signal) ? "cancelled" : "uncertain",
    );
  }
  return {
    kind: "managed",
    stream(request, signal) {
      const input = generationRequestSchema.parse(request);
      return receive(
        { callId: input.callId, afterSeq: 0, digest: fingerprint(input) },
        input,
        signal,
      );
    },
    reattach(callId, afterSeq, signal, digest) {
      return receive({ callId, afterSeq, digest }, null, signal);
    },
    status: (id, signal, digest) => lookup(id, signal, digest),
    async usage(signal) {
      try {
        const response = await request("usage", {
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        });
        if (response.status !== 200) {
          await response.body?.cancel();
          throw new Error();
        }
        return usageResponseSchema.parse(await readJson(response)).generations;
      } catch {
        throw new Error("Cannot retrieve account usage.");
      }
    },
  };
}
