import type { Auth } from "@repo/auth";
import { type Account, accountSchema } from "@repo/contracts/account";
import { createMiddleware } from "hono/factory";

export function requireUser(auth: Auth) {
  return createMiddleware<{ Variables: { user: Account; sessionId: string } }>(async (c, next) => {
    const session = await auth.api.getSession({
      headers: c.req.raw.headers,
      query: { disableCookieCache: true },
    });
    if (!session) return c.json({ error: "unauthorized" }, 401);
    c.set("user", accountSchema.parse(session.user));
    c.set("sessionId", session.session.id);
    await next();
  });
}
