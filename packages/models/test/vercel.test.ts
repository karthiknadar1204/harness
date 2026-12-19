import { afterAll, expect, test } from "bun:test";
import { requestCatalogue } from "../src/catalogue/vercel.ts";

const feed = JSON.stringify({
  object: "list",
  data: [{ id: "creator/model", type: "language", name: "Model 你好" }],
});
const encoder = new TextEncoder();

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    if (
      request.method !== "GET" ||
      request.headers.has("authorization") ||
      request.headers.has("cookie") ||
      request.headers.get("accept") !== "application/json"
    )
      return new Response(null, { status: 403 });
    const path = new URL(request.url).pathname;
    switch (path) {
      case "/redirect":
        return Response.redirect(new URL("/models", request.url).href);
      case "/unavailable":
        return new Response(feed, { status: 503 });
      case "/partial":
        return new Response(feed, { status: 206 });
      case "/empty":
        return Response.json({ object: "list", data: [] });
      case "/malformed":
        return new Response("{");
      case "/large":
        return new Response(feed + " ".repeat(4 * 1024 * 1024));
      case "/oversize-stream":
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(feed));
              for (let n = 0; n < 65; n++)
                controller.enqueue(encoder.encode(" ".repeat(64 * 1024)));
              controller.close();
            },
          }),
        );
      case "/slow":
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(" "));
            },
          }),
        );
      case "/models":
        return new Response(feed);
      default:
        return new Response(null, { status: 404 });
    }
  },
});
afterAll(() => server.stop(true));

function download(path: string) {
  return requestCatalogue(new URL(path, server.url).href, AbortSignal.timeout(2000));
}

test("a public GET retrieves and validates catalogue data with no credentials", async () => {
  const fetched = await download("/models");
  expect(fetched.models).toHaveLength(1);
  expect(fetched.models[0]?.name).toBe("Model 你好");
});

test("redirects, errors, partial responses, malformed JSON and empty catalogues fail closed", async () => {
  for (const route of ["/redirect", "/unavailable", "/partial", "/malformed", "/empty"]) {
    await expect(download(route)).rejects.toThrow("valid Vercel model catalogue");
  }
});

test("downloads enforce the byte limit on both announced and streaming bodies", async () => {
  for (const route of ["/large", "/oversize-stream"]) {
    await expect(download(route)).rejects.toThrow("valid Vercel model catalogue");
  }
});

test("a stalled catalogue body is subject to the request deadline", async () => {
  const signal = AbortSignal.timeout(100);
  await expect(requestCatalogue(new URL("/slow", server.url).href, signal)).rejects.toThrow(
    "timed out",
  );
}, 2000);
