import { expect, test } from "bun:test";
import { readJson, serverEvents } from "../src/stream.ts";

function framed(bytes: Uint8Array) {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
      c.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
}

test("SSE preserves split UTF-8, comments, multi-line data, CRLF and event boundaries", async () => {
  const raw =
    "\uFEFF: connected\r\nid: 1\r\nevent: item\r\ndata: 💡\r\ndata:  more\r\n\r\ndata:no id\r\rdata:[DONE]\n\n";
  expect(await Array.fromAsync(serverEvents(framed(Buffer.from(raw))))).toEqual([
    { id: "1", data: "💡\n more" },
    { id: null, data: "no id" },
    { id: null, data: "[DONE]" },
  ]);
});

test("malformed UTF-8, incomplete frames, misleading content types and oversized streams are rejected", async () => {
  for (const response of [
    framed(Uint8Array.of(0xff, 10, 10)),
    framed(Buffer.from("data: event\n")),
    new Response("data: wrong type\n\n"),
    new Response(`data: ${"a".repeat(128 * 1024)}\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    }),
    new Response("data: 1\n\n", {
      headers: { "Content-Type": "text/event-stream", "Content-Length": "9000000" },
    }),
    new Response(":ping\n\n".repeat(620000), { headers: { "Content-Type": "text/event-stream" } }),
  ]) {
    await expect(Array.fromAsync(serverEvents(response))).rejects.toThrow();
  }
});

test("status and usage responses are bounded before parsing", async () => {
  expect(await readJson(Response.json({ ok: true }))).toEqual({ ok: true });
  await expect(readJson(new Response("{}"))).rejects.toThrow();
  await expect(readJson(Response.json("a".repeat(3 * 1024 * 1024)))).rejects.toThrow();
});
