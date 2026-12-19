import type { createApp } from "./app.ts";

export function listen(app: ReturnType<typeof createApp>, port: number) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(request, listener) {
      if (new URL(request.url).pathname.startsWith("/v1/generations"))
        listener.timeout(request, 120);
      const client = listener.requestIP(request);
      request.headers.delete("x-forwarded-for");
      if (client) request.headers.set("x-forwarded-for", client.address);
      return app.fetch(request);
    },
  });
}
