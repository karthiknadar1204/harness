import { type GenerationEvent, generationEventSchema } from "@repo/contracts/generations";
import type { OperationKey } from "@repo/contracts/operations";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";

type Payload<T> = T extends GenerationEvent ? Omit<T, "callId" | "seq"> : never;
type Event = Payload<GenerationEvent>;
const maxStreams = 32;
const maxBytes = 1024 * 1024;
const maxEvents = 8192;
const retentionMs = 120_000;

export class GenerationChannel {
  readonly #events: string[] = [];
  readonly #cancel = new AbortController();
  readonly #finished = Promise.withResolvers<void>();
  #next = Promise.withResolvers<void>();
  #bytes = 0;
  #terminal = false;
  #listeners = 0;

  constructor(readonly callId: OperationKey) {
    this.emit({ type: "start" });
  }
  get signal() {
    return this.#cancel.signal;
  }
  get completed() {
    return this.#terminal;
  }
  get finished() {
    return this.#finished.promise;
  }
  get sequence() {
    return this.#events.length;
  }

  cancel() {
    if (!this.#terminal) this.#cancel.abort();
  }

  #wake() {
    this.#next.resolve();
    this.#next = Promise.withResolvers<void>();
  }

  emit(payload: Event) {
    if (this.#terminal) throw new Error("Generation finished.");
    const terminal = payload.type === "finish" || payload.type === "error";
    const value = JSON.stringify(
      generationEventSchema.parse({ ...payload, callId: this.callId, seq: this.sequence + 1 }),
    );
    const size = Buffer.byteLength(value);
    if (
      !terminal &&
      (size > 96 * 1024 || this.#bytes + size > maxBytes || this.sequence >= maxEvents)
    )
      throw new Error("Generation exceeds stream limit.");
    this.#bytes += size;
    this.#events.push(value);
    this.#wake();
    if (terminal) {
      this.#terminal = true;
      this.#finished.resolve();
    }
  }

  stream(c: Context, after: number) {
    if (after > this.sequence) return c.json({ error: "invalid_request" }, 400);
    if (this.#listeners >= 8) return c.json({ error: "limit" }, 429);
    this.#listeners++;
    const response = streamSSE(c, async (stream) => {
      stream.onAbort(() => this.#wake());
      let cursor = after;
      try {
        while (!stream.aborted) {
          const data = this.#events[cursor];
          if (data !== undefined) {
            await stream.writeSSE({ id: String(++cursor), data });
            continue;
          }
          if (this.#terminal) return;
          await this.#next.promise;
        }
      } finally {
        this.#listeners--;
      }
    });
    response.headers.set("Cache-Control", "private, no-store, no-transform");
    response.headers.set("X-Accel-Buffering", "no");
    return response;
  }
}

export function generationStreams() {
  const streams = new Map<
    string,
    { channel: GenerationChannel; timer: ReturnType<typeof setTimeout> | null }
  >();
  let reserving = 0;
  function key(userId: string, callId: OperationKey) {
    return JSON.stringify([userId, callId]);
  }

  function slot() {
    if (reserving + streams.size >= maxStreams) {
      const finished = streams.entries().find(([, entry]) => entry.channel.completed);
      if (!finished) return null;
      if (finished[1].timer) clearTimeout(finished[1].timer);
      streams.delete(finished[0]);
    }
    reserving++;
    return {
      create(userId: string, callId: OperationKey) {
        const id = key(userId, callId);
        const stream = new GenerationChannel(callId);
        streams.set(id, { channel: stream, timer: null });
        void stream.finished.then(() => {
          const entry = streams.get(id);
          if (entry?.channel === stream) {
            entry.timer = setTimeout(() => streams.delete(id), retentionMs).unref();
          }
        });
        return stream;
      },
      [Symbol.dispose]() {
        reserving--;
      },
    };
  }
  return {
    slot,
    get: (userId: string, callId: OperationKey) => streams.get(key(userId, callId))?.channel,
  };
}
export type GenerationStreams = ReturnType<typeof generationStreams>;
