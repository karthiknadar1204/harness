import type { AccountDatabase } from "@repo/account-db";
import { deleteHistory, listHistory, readHistory, saveHistory } from "@repo/account-db/history";
import type { Auth } from "@repo/auth";
import {
  historyBodyBytes,
  historyDetailSchema,
  historyDownloadSchema,
  historyIdSchema,
  historyListSchema,
  historyQuerySchema,
  historyReceiptSchema,
  historyRevisionSchema,
  historyUploadSchema,
} from "@repo/contracts/history";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { requireUser } from "../middleware/require-user.ts";
import { sameOrigin } from "../middleware/same-origin.ts";
import { exportHistory } from "../services/history-export.ts";

const jsonBody = createMiddleware(async (c, next) => {
  if (!/^application\/json(?:\s*;|$)/i.test(c.req.header("Content-Type") ?? ""))
    return c.json({ error: "unsupported_media_type" }, 415);
  await next();
});
const limit = bodyLimit({
  maxSize: historyBodyBytes,
  onError: (c) => c.json({ error: "payload_too_large" }, 413),
});
const identify = createMiddleware<{ Variables: { exportId: string } }>(async (c, next) => {
  const id = historyIdSchema.safeParse(c.req.param("id"));
  if (!id.success) return c.json({ error: "not_found" }, 404);
  c.set("exportId", id.data);
  await next();
});

export function historyRoutes(auth: Auth, db: AccountDatabase) {
  const routes = new Hono()
    .use("*", async (c, next) => {
      c.header("Cache-Control", "private, no-store");
      c.header("Referrer-Policy", "no-referrer");
      c.header("X-Content-Type-Options", "nosniff");
      await next();
    })
    .use("*", requireUser(auth))
    .use("*", async (c, next) => {
      const account = c.req.header("X-Harness-Account");
      if ((c.req.method === "PUT" || account !== undefined) && account !== c.var.user.id)
        return c.json({ error: "account_mismatch" }, 403);
      await next();
    });
  const origin = sameOrigin(auth);

  routes.get("/", async (c) => {
    const params = new URL(c.req.url).searchParams;
    const query = Object.fromEntries(params);
    const filter = historyQuerySchema.safeParse(query);
    if (!filter.success || params.size !== Object.keys(query).length)
      return c.json({ error: "invalid_request" }, 400);
    const { q, offset = 0 } = filter.data;
    const result = await listHistory(db, { userId: c.var.user.id, q, offset });
    return c.json(historyListSchema.parse(result));
  });

  routes.get("/:id", identify, async (c) => {
    const detail = await readHistory(db, { userId: c.var.user.id, exportId: c.var.exportId });
    if (!detail) return c.json({ error: "not_found" }, 404);
    return c.json(historyDetailSchema.parse(detail));
  });

  routes.put("/:id", origin, identify, jsonBody, limit, async (c) => {
    const body = historyUploadSchema.safeParse(await c.req.json<unknown>().catch(() => undefined));
    if (!body.success || body.data.exportId !== c.var.exportId)
      return c.json({ error: "invalid_request" }, 400);
    const owner = { userId: c.var.user.id, sessionId: c.var.sessionId };
    const result = await saveHistory(db, owner, body.data);
    if (result === "unauthorized") return c.json({ error: "unauthorized" }, 401);
    if (result === "deleted") return c.json({ error: "deleted" }, 410);
    if (result === "conflict") return c.json({ error: "revision_conflict" }, 409);
    const { exportId, revision } = body.data;
    return c.json(historyReceiptSchema.parse({ exportId, revision }));
  });

  routes.delete("/:id", origin, identify, async (c) => {
    const params = new URL(c.req.url).searchParams;
    const raw = params.get("revision");
    const revision = historyRevisionSchema.safeParse(Number(raw));
    if (params.size !== 1 || !raw || !/^[1-9]\d*$/.test(raw) || !revision.success)
      return c.json({ error: "invalid_request" }, 400);
    const owner = { userId: c.var.user.id, sessionId: c.var.sessionId };
    const result = await deleteHistory(db, owner, {
      exportId: c.var.exportId,
      revision: revision.data,
    });
    if (result === "unauthorized") return c.json({ error: "unauthorized" }, 401);
    if (result === "missing") return c.json({ error: "not_found" }, 404);
    if (result === "conflict") return c.json({ error: "revision_conflict" }, 409);
    return c.body(null, 204);
  });

  routes.post("/:id/download", origin, identify, jsonBody, limit, async (c) => {
    const request = historyDownloadSchema.safeParse(
      await c.req.json<unknown>().catch(() => undefined),
    );
    if (!request.success) return c.json({ error: "invalid_request" }, 400);
    const detail = await readHistory(db, { userId: c.var.user.id, exportId: c.var.exportId });
    if (!detail) return c.json({ error: "not_found" }, 404);
    if (request.data.revision !== detail.revision)
      return c.json({ error: "revision_conflict" }, 409);
    const file = exportHistory(historyDetailSchema.parse(detail), request.data);
    if (!file) return c.json({ error: "invalid_selection" }, 400);
    c.header("Content-Disposition", `attachment; filename="${file.filename}"`);
    c.header("Content-Security-Policy", "default-src 'none'; sandbox");
    c.header("Content-Type", `${file.type}; charset=utf-8`);
    return c.body(file.content);
  });
  return routes;
}
