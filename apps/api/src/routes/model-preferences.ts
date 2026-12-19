import type { AccountDatabase } from "@repo/account-db";
import { currentPreference, savePreference } from "@repo/account-db/model-preferences";
import type { Auth } from "@repo/auth";
import { preferenceIntentSchema } from "@repo/contracts/preferences";
import { Hono } from "hono";
import { requireUser } from "../middleware/require-user.ts";
import type { ModelDirectory } from "../services/models.ts";
import { OperationRejected, operationWrite } from "../services/operations.ts";

export function modelPreferenceRoutes(auth: Auth, db: AccountDatabase, directory: ModelDirectory) {
  const routes = new Hono();
  const path = "/model-preferences";
  routes.use(path, async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  routes.get(path, requireUser(auth), async (c) => {
    const preference = await currentPreference(db, c.var.user.id);
    return c.json({ preference });
  });
  routes.route(
    path,
    operationWrite({
      auth,
      db,
      kind: "model-preference",
      schema: preferenceIntentSchema,
      async prepare({ userId, intent: { modelId } }) {
        const availability = await directory.preparePreference(userId, modelId);
        return async (tx) => {
          const status = availability();
          if (status === "restricted") throw new OperationRejected(403, "model_restricted");
          if (status === "unavailable") throw new OperationRejected(422, "model_unavailable");
          return savePreference(tx, { userId, modelId });
        };
      },
    }),
  );
  return routes;
}
