import type { AccountDatabase } from "@repo/account-db";
import { getGeneration, getGenerationDigest, listUsage } from "@repo/account-db/usage";
import type { Auth } from "@repo/auth";
import { operationKeySchema } from "@repo/contracts/operations";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { requireUser } from "../middleware/require-user.ts";
import type { ManagedGateway } from "../services/gateway.ts";
import type { GenerationStreams } from "../services/live-generations.ts";
import { generationSettlement } from "../services/settlement.ts";

export function sameOrigin(auth: Auth) {
  return createMiddleware(async (c, next) => {
    const origin = c.req.header("Origin");
    if ((origin || c.req.header("Cookie")) && origin !== auth.options.baseURL)
      return c.json({ error: "denied" }, 403);
    await next();
  });
}

export function generationStatusRoutes(
  auth: Auth,
  db: AccountDatabase,
  streams: GenerationStreams,
  gateway: ManagedGateway | null,
) {
  const routes = new Hono();
  const reconcile = generationSettlement(db, gateway);
  const base = "/generations/:callId";
  routes.get("/usage", requireUser(auth), async (c) => {
    const userId = c.var.user.id;
    const generations = await listUsage(db, userId);
    const pending = generations
      .filter((row) => row.generationId && row.status !== "running" && row.usage?.costUsd == null)
      .slice(0, 4);
    const updated = await Promise.all(pending.map((row) => reconcile(userId, row)));
    const changes = new Map(updated.map((row) => [row.callId, row]));
    return c.json({ generations: generations.map((row) => changes.get(row.callId) ?? row) });
  });
  const user = requireUser(auth);
  async function lookup(userId: string, rawId: string, digest: string | undefined) {
    const id = operationKeySchema.safeParse(rawId);
    if (!id.success) return null;
    const ref = { userId, callId: id.data };
    const status = await getGeneration(db, ref);
    if (!status) return null;
    if (digest !== undefined && (await getGenerationDigest(db, ref)) !== digest) return "conflict";
    return status;
  }
  routes.get(base, user, async (c) => {
    const userId = c.var.user.id;
    const status = await lookup(userId, c.req.param("callId"), c.req.header("X-Request-Digest"));
    if (!status) return c.json({ error: "not_found" }, 404);
    if (status === "conflict") return c.json({ error: "conflict" }, 409);
    return c.json(await reconcile(userId, status));
  });
  routes.get(`${base}/stream`, user, async (c) => {
    const userId = c.var.user.id;
    const status = await lookup(userId, c.req.param("callId"), c.req.header("X-Request-Digest"));
    if (!status) return c.json({ error: "not_found" }, 404);
    if (status === "conflict") return c.json({ error: "conflict" }, 409);
    const cursor = c.req.header("Last-Event-ID") ?? "0";
    if (!/^\d{1,8}$/.test(cursor)) return c.json({ error: "invalid_request" }, 400);
    const live = streams.get(userId, status.callId);
    if (live && (!live.completed || Number(cursor) !== live.sequence))
      return live.stream(c, Number(cursor));
    return c.json(await reconcile(userId, status));
  });
  routes.delete(base, user, sameOrigin(auth), async (c) => {
    const userId = c.var.user.id;
    const status = await lookup(userId, c.req.param("callId"), c.req.header("X-Request-Digest"));
    if (!status) return c.json({ error: "not_found" }, 404);
    if (status === "conflict") return c.json({ error: "conflict" }, 409);
    const live = streams.get(userId, status.callId);
    if (!live)
      return status.status === "running" ? c.json({ error: "unavailable" }, 503) : c.json(status);
    live.cancel();
    await live.finished;
    const final = await getGeneration(db, { userId, callId: status.callId });
    return final ? c.json(final) : c.json({ error: "not_found" }, 404);
  });
  return routes;
}
