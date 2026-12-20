import { expect, test } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { gatewayFetch } from "../src/services/gateway.ts";

test("a dropped Gateway connection cannot replay a completed POST on a warm socket", async () => {
  let warmPort: number | undefined;
  const posts: { port: number | undefined; body: string }[] = [];
  const server = createServer(async (request, response) => {
    if (request.method === "GET") {
      warmPort = request.socket.remotePort;
      response.end();
      return;
    }
    posts.push({ port: request.socket.remotePort, body: await text(request) });
    request.socket.destroy();
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback port.");
    const url = `http://127.0.0.1:${address.port}/language-model`;
    await (await fetch(url, { keepalive: true })).text();
    expect(warmPort).toBeDefined();
    const body = JSON.stringify({ sessionId: crypto.randomUUID() });
    await expect(
      gatewayFetch(url, { method: "POST", body, signal: AbortSignal.timeout(2_000) }),
    ).rejects.toThrow();
    expect(posts.map((post) => post.body)).toEqual([body]);
    expect(posts[0]?.port).not.toBe(warmPort);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
