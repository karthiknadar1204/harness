import type { createApp } from "./app.ts";

export function listen(app: ReturnType<typeof createApp>, port: number) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(request, listener) {
      const client = listener.requestIP(request);
      request.headers.delete("x-forwarded-for");
      if (client) request.headers.set("x-forwarded-for", client.address);
      return app.fetch(request);
    },
  });
}
