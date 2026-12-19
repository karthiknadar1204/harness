import type { AccountDatabase } from "@repo/account-db";
import type { Auth } from "@repo/auth";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { accountRoutes } from "./routes/account.ts";
import { modelPreferenceRoutes } from "./routes/model-preferences.ts";
import { modelRoutes } from "./routes/models.ts";
import { operationRoutes } from "./routes/operations.ts";
import { createModelDirectory, type ModelOptions } from "./services/models.ts";

type AppOptions = { auth: Auth; db: AccountDatabase; models?: ModelOptions };

export function createApp({
  auth,
  db,
  models = { catalogue: "bundled", accounts: new Map(), allowedModels: null },
}: AppOptions) {
  const app = new Hono();
  app.onError((_error, c) => c.json({ error: "internal_error" }, 500));
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/ready", async (c) => {
    try {
      await db.$client.query(
        "SELECT 1 FROM device_code, operations, operation_attempts, model_preferences LIMIT 0",
      );
      return c.json({ status: "ready" });
    } catch {
      return c.json({ status: "unavailable" }, 503);
    }
  });
  app.use("/api/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
  });
  app.use("/api/auth/*", bodyLimit({ maxSize: 16 * 1024 }));
  app.route("/api", accountRoutes(auth));
  app.route("/api", operationRoutes(auth, db));
  const directory = createModelDirectory(models);
  app.route("/v1", modelRoutes(auth, directory));
  app.route("/v1", modelPreferenceRoutes(auth, db, directory));
  return app;
}
