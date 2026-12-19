import type { Auth } from "@repo/auth";
import { Hono } from "hono";
import { requireUser } from "../middleware/require-user.ts";

export function accountRoutes(auth: Auth) {
  const routes = new Hono();
  routes.get("/me", requireUser(auth), (c) => c.json(c.var.user));

  routes.use("/auth/device", async (c, next) => {
    if (
      c.req.header("sec-fetch-site") === "cross-site" ||
      c.req.header("sec-fetch-mode") === "navigate"
    ) {
      return c.json({ error: "forbidden" }, 403);
    }
    await next();
  });
  routes.use("/auth/device", requireUser(auth));

  const handle = async (request: Request) => {
    const response = await auth.handler(request);
    response.headers.delete("set-auth-token");
    response.headers.delete("access-control-expose-headers");
    return response;
  };

  routes.on("GET", ["/auth/callback/github", "/auth/device", "/auth/error"], (c) =>
    handle(c.req.raw),
  );
  routes.on(
    "POST",
    [
      "/auth/sign-in/social",
      "/auth/sign-out",
      "/auth/device/code",
      "/auth/device/token",
      "/auth/device/approve",
      "/auth/device/deny",
    ],
    (c) => handle(c.req.raw),
  );
  return routes;
}
