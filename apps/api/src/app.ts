import type { AccountDatabase } from "@repo/account-db";
import type { Auth } from "@repo/auth";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { accountRoutes } from "./routes/account.ts";
import { deviceRoutes } from "./routes/devices.ts";
import { generationRoutes } from "./routes/generations.ts";
import { historyRoutes } from "./routes/history.ts";
import { modelPreferenceRoutes } from "./routes/model-preferences.ts";
import { modelRoutes } from "./routes/models.ts";
import { operationRoutes } from "./routes/operations.ts";
import { createModelDirectory, type ModelOptions } from "./services/models.ts";
import type { GenerationConfig } from "./services/quota.ts";

type AppOptions = {
  auth: Auth;
  db: AccountDatabase;
  models?: ModelOptions;
  generation?: GenerationConfig | null;
};

export function createApp({
  auth,
  db,
  generation = null,
  models = { catalogue: "bundled", accounts: new Map(), allowedModels: null },
}: AppOptions) {
  const app = new Hono();
  app.onError((_error, c) => c.json({ error: "internal_error" }, 500));
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/ready", async (c) => {
    try {
      await db.$client.query(
        "SELECT generations.activity, generations.receipt_checked_at, generation_charges.reconciled FROM device_code, operations, operation_attempts, model_preferences, generations, generation_charges, history_transcripts, history_messages LIMIT 0",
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
  app.route("/v1", deviceRoutes(auth, db));
  app.route("/v1/history", historyRoutes(auth, db));
  app.route("/v1", modelRoutes(auth, directory));
  app.route("/v1", modelPreferenceRoutes(auth, db, directory));
  app.route("/v1", generationRoutes(auth, db, directory, generation));
  return app;
}
