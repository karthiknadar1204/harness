import type { Auth } from "@repo/auth";
import { createMiddleware } from "hono/factory";

export function sameOrigin(auth: Auth) {
  return createMiddleware(async (c, next) => {
    const origin = c.req.header("Origin");
    if (
      c.req.header("Sec-Fetch-Site") === "cross-site" ||
      ((origin || c.req.header("Cookie")) && origin !== auth.options.baseURL)
    )
      return c.json({ error: "denied" }, 403);
    await next();
  });
}
