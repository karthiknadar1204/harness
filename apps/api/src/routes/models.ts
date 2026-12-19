import type { Auth } from "@repo/auth";
import { Hono } from "hono";
import { requireUser } from "../middleware/require-user.ts";
import { createModelDirectory, type ModelOptions } from "../services/models.ts";

export function modelRoutes(auth: Auth, options: ModelOptions) {
  const routes = new Hono();
  const directory = createModelDirectory(options);
  routes.use("/models", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  routes.get("/models", requireUser(auth), async (c) => c.json(await directory(c.var.user.id)));
  return routes;
}
