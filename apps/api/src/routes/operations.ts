import type { AccountDatabase } from "@repo/account-db";
import { getOperation } from "@repo/account-db/operations";
import type { Auth } from "@repo/auth";
import { receiptSchema } from "@repo/contracts/operations";
import { Hono } from "hono";
import { requireUser } from "../middleware/require-user.ts";

export function operationRoutes(auth: Auth, db: AccountDatabase) {
  const routes = new Hono();
  routes.get("/operations/:id", requireUser(auth), async (c) => {
    const id = receiptSchema.shape.id.safeParse(c.req.param("id"));
    const receipt = id.success
      ? await getOperation(db, { userId: c.var.user.id, id: id.data })
      : null;
    if (!receipt) return c.json({ error: "operation_not_found" }, 404);
    return c.json(receipt);
  });
  return routes;
}
