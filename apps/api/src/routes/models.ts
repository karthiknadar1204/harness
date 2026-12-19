import type { Auth } from "@repo/auth";
import { Hono } from "hono";
import { requireUser } from "../middleware/require-user.ts";
import type { ModelDirectory } from "../services/models.ts";

export function modelRoutes(auth: Auth, directory: ModelDirectory) {
  const routes = new Hono();
  routes.use("/models", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  routes.get("/models", requireUser(auth), async (c) =>
    c.json(await directory.list(c.var.user.id)),
  );
  return routes;
}
