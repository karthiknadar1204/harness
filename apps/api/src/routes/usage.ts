import type { AccountDatabase } from "@repo/account-db";
import { listUsage } from "@repo/account-db/usage";
import { claimPendingUsage, usageReport } from "@repo/account-db/usage-report";
import type { Auth } from "@repo/auth";
import { usageFilterSchema, usageRange } from "@repo/contracts/usage";
import { Hono } from "hono";
import { requireUser } from "../middleware/require-user.ts";
import type { generationSettlement } from "../services/settlement.ts";

export function usageRoutes(
  auth: Auth,
  db: AccountDatabase,
  reconcile: ReturnType<typeof generationSettlement> | null,
) {
  const routes = new Hono();
  const user = requireUser(auth);
  async function refresh(scope: Parameters<typeof claimPendingUsage>[1]) {
    if (!reconcile) return;
    const pending = await claimPendingUsage(db, scope);
    await Promise.all(pending.map((row) => reconcile(scope.userId, row)));
  }

  routes.get("/usage", user, async (c) => {
    const userId = c.var.user.id;
    await refresh({ userId });
    return c.json({ generations: await listUsage(db, userId) });
  });
  routes.get("/usage/report", user, async (c) => {
    const params = new URL(c.req.url).searchParams;
    const query = Object.fromEntries(params);
    const filter = usageFilterSchema.safeParse(query);
    if (!filter.success || params.size !== Object.keys(query).length)
      return c.json({ error: "invalid_request" }, 400);
    let range: ReturnType<typeof usageRange>;
    try {
      range = usageRange(filter.data, new Date());
    } catch (error) {
      if (error instanceof RangeError) return c.json({ error: "invalid_request" }, 400);
      throw error;
    }
    const userId = c.var.user.id;
    const scope = { ...filter.data, ...range, userId };
    await refresh(scope);
    return c.json(await usageReport(db, scope));
  });
  return routes;
}
