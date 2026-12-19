import { expect, test } from "bun:test";
import { generationRequestSchema } from "@repo/contracts/generations";
import { chatEvents } from "../src/adapters/chat.ts";
import { managedEvents } from "../src/adapters/managed.ts";
import { directProvider, localProvider, managedProvider } from "../src/provider.ts";

const request = generationRequestSchema.parse({
  callId: "first",
  modelId: "local/tiny",
  mode: "ask",
  purpose: "answer",
  messages: [{ role: "user", content: "Reply with ok." }],
  maxOutputTokens: 32,
  tools: false,
});
const { callId } = request;

function sse(data: string) {
  return new Response(data, { headers: { "content-type": "text/event-stream" } });
}
function event(seq: number, body: object) {
  return `id: ${seq}\ndata: ${JSON.stringify({ seq, callId, ...body })}\n\n`;
}
function chat(data: unknown[]) {
  return sse(
    data
      .map((item) => `data: ${typeof item === "string" ? item : JSON.stringify(item)}\n\n`)
      .join(""),
  );
}

test("the managed decoder validates ownership, ordinals, frame IDs, start and termination", async () => {
  const start = event(1, { type: "start" });
  const text = event(2, { type: "text", text: "한글" });
  const end = event(3, { type: "error", code: "cancelled" });
  const lines = await Array.fromAsync(managedEvents(sse(start + text + end + end), callId, 0));
  expect(lines.map((line) => line.seq)).toEqual([1, 2, 3]);
  expect(await Array.fromAsync(managedEvents(sse(text + end), callId, 1))).toEqual(lines.slice(1));
  for (const data of [
    start + text,
    start + end,
    start + start,
    start + event(2, { type: "start" }) + end,
    start + event(2, { type: "text", text: "wrong", callId: "other" }) + end,
    event(1, { type: "text", text: "wrong" }) + text + end,
    start + text.replace("id: 2", "id: 3") + end,
    start + event(2, { type: "text", text: "", seq: 2 }) + end,
    start + event(2, { type: "text", text: "wrong", extra: true }) + end,
  ]) {
    await expect(Array.fromAsync(managedEvents(sse(data), callId, 0))).rejects.toThrow();
  }
});

test("compatible chunks translate into text, provider ID and final token accounting", async () => {
  const result = await Array.fromAsync(
    chatEvents(
      chat([
        { id: "answer-1", choices: [{ delta: { role: "assistant", content: null } }] },
        { id: "answer-1", choices: [{ delta: { content: "Hello!" } }] },
        { id: "answer-1", choices: [{ delta: {}, finish_reason: "stop" }] },
        {
          id: "answer-1",
          choices: [],
          usage: {
            prompt_tokens: 7,
            completion_tokens: 5,
            prompt_tokens_details: { cached_tokens: 2 },
            completion_tokens_details: { reasoning_tokens: 1 },
          },
        },
        "[DONE]",
      ]),
      request,
    ),
  );
  expect(result).toEqual([
    { seq: 1, callId, type: "start" },
    { seq: 2, callId, type: "provider", generationId: "answer-1" },
    { seq: 3, callId, type: "text", text: "Hello!" },
    {
      seq: 4,
      callId,
      type: "finish",
      reason: "stop",
      usage: {
        inputTokens: 7,
        outputTokens: 5,
        cacheReadTokens: 2,
        cacheWriteTokens: null,
        reasoningTokens: 1,
        costUsd: null,
      },
    },
  ]);
});

test("partial answers, changing request IDs and undeclared tools are never marked complete", async () => {
  const delta = { id: "first", choices: [{ delta: { content: "partial" } }] };
  const end = { id: "first", choices: [{ delta: {}, finish_reason: "stop" }] };
  for (const rows of [
    [delta],
    [delta, "[DONE]"],
    [delta, end],
    [delta, { ...end, id: "other" }, "[DONE]"],
    [end, delta, "[DONE]"],
    [{ choices: [{ delta: { tool_calls: [{ function: { name: "run" } }] } }] }, end, "[DONE]"],
  ]) {
    await expect(Array.fromAsync(chatEvents(chat(rows), request))).rejects.toThrow();
  }
});

test("declared local endpoints are strictly loopback and credentials cannot contain headers", () => {
  for (const origin of [
    "http://127.0.0.1:1234",
    "http://localhost:1234/v1/",
    "http://[::1]:80/v1",
  ]) {
    expect(localProvider(origin).kind).toBe("local");
  }
  for (const origin of [
    "https://example.org",
    "http://127.0.0.2:1234",
    "http://127.0.0.1:11434/v1?key=x",
    "http://token@localhost:1234",
    "http://localhost.evil:80",
    "http://localhost:0",
    "http://localhost:65536",
    "http://127.0.0.1:8080/v1/chat/completions",
    "http://localhost:80/../v1",
    "http://127.1:80",
  ])
    expect(() => localProvider(origin)).toThrow();
  expect(() => managedProvider("http://example.com", "token")).toThrow();
  for (const key of ["", "\r\nother: credential", "two words"]) {
    expect(() => directProvider(key)).toThrow();
    expect(() => managedProvider("https://example.com", key)).toThrow();
  }
});

test("unselected models, pre-cancellation and disconnected streams never dispatch", async () => {
  const local = localProvider("http://127.0.0.1:11434");
  const direct = directProvider("not-used");
  const managed = managedProvider("https://example.com", "not-used");
  const other = generationRequestSchema.parse({ ...request, modelId: "openai/gpt-5-mini" });
  const controller = new AbortController();
  for (const stream of [
    local.stream(other, controller.signal),
    direct.stream(request, controller.signal),
  ]) {
    expect(await Array.fromAsync(stream)).toEqual([
      { seq: 1, callId, type: "error", code: "denied" },
    ]);
  }
  for (const provider of [managed, direct, local]) {
    const input = provider.kind === "local" ? request : other;
    const cancel = await Array.fromAsync(provider.stream(input, AbortSignal.abort()));
    expect(cancel).toEqual([{ seq: 1, callId, type: "error", code: "cancelled" }]);
    const disconnected = await Array.fromAsync(
      provider.stream(input, AbortSignal.abort("disconnect")),
    );
    expect(disconnected).toEqual([{ seq: 1, callId, type: "error", code: "uncertain" }]);
  }
  const resumed = await Array.fromAsync(managed.reattach(callId, 3, AbortSignal.abort()));
  expect(resumed).toEqual([{ seq: 4, callId, type: "error", code: "cancelled" }]);
});

test("managed requests reject local model names without sending their context", async () => {
  const provider = managedProvider("http://127.0.0.1:1", "not-used");
  expect(await Array.fromAsync(provider.stream(request, AbortSignal.timeout(1000)))).toEqual([
    { seq: 1, callId, type: "error", code: "denied" },
  ]);
});
