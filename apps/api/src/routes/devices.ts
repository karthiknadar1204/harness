import type { AccountDatabase } from "@repo/account-db";
import { listDevices, revokeDevice } from "@repo/account-db/devices";
import type { Auth } from "@repo/auth";
import { deviceIdSchema, devicesSchema } from "@repo/contracts/devices";
import { Hono } from "hono";
import { requireUser } from "../middleware/require-user.ts";
import { sameOrigin } from "../middleware/same-origin.ts";

export function deviceRoutes(auth: Auth, db: AccountDatabase) {
  const routes = new Hono();
  const user = requireUser(auth);
  routes.use("/devices/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  routes.get("/devices", user, async (c) => {
    const devices = await listDevices(db, { userId: c.var.user.id, sessionId: c.var.sessionId });
    return c.json(devicesSchema.parse({ devices }));
  });
  routes.delete("/devices/:id", user, sameOrigin(auth), async (c) => {
    const id = deviceIdSchema.safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "not_found" }, 404);
    const viewer = { userId: c.var.user.id, sessionId: c.var.sessionId };
    if (id.data === viewer.sessionId) return c.json({ error: "current_device" }, 409);
    if (!(await revokeDevice(db, viewer, id.data))) return c.json({ error: "not_found" }, 404);
    return c.body(null, 204);
  });
  return routes;
}
