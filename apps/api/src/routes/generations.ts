import type { AccountDatabase } from "@repo/account-db";
import { lookupOperation } from "@repo/account-db/operations";
import { getGeneration, reserveGeneration } from "@repo/account-db/usage";
import type { Auth } from "@repo/auth";
import { type GenerationStatus, generationRequestSchema } from "@repo/contracts/generations";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { requireUser } from "../middleware/require-user.ts";
import { sameOrigin } from "../middleware/same-origin.ts";
import { managedGateway, managedModel, managedProvider } from "../services/gateway.ts";
import { generationStreams } from "../services/live-generations.ts";
import type { ModelDirectory } from "../services/models.ts";
import {
  type GenerationConfig,
  generationConfigSchema,
  quoteGeneration,
} from "../services/quota.ts";
import { dispatch } from "../services/settlement.ts";
import { generationStatusRoutes } from "./generation-status.ts";

export function generationRoutes(
  auth: Auth,
  db: AccountDatabase,
  directory: ModelDirectory,
  options: GenerationConfig | null,
) {
  const routes = new Hono();
  const streams = generationStreams();
  const config = options && generationConfigSchema.parse(options);
  const gateway = config && managedGateway(config.apiKey);
  routes.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  routes.route("/", generationStatusRoutes(auth, db, streams, gateway));
  routes.post(
    "/generations",
    requireUser(auth),
    sameOrigin(auth),
    bodyLimit({ maxSize: 416 * 1024, onError: (c) => c.json({ error: "invalid_request" }, 413) }),
    async (c) => {
      const userId = c.var.user.id;
      if (!/^application\/json(?:\s*;|$)/i.test(c.req.header("Content-Type") ?? ""))
        return c.json({ error: "invalid_request" }, 400);
      const parsed = generationRequestSchema.safeParse(
        await c.req.json<unknown>().catch(() => undefined),
      );
      if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
      const request = parsed.data;
      const { callId, modelId, mode } = request;
      const key = c.req.header("Idempotency-Key");
      if (key !== undefined && key !== callId) return c.json({ error: "invalid_request" }, 400);

      function replay(status: GenerationStatus | null) {
        if (!status) return c.json({ error: "conflict" }, 409);
        const live = streams.get(userId, callId);
        return live ? live.stream(c, 0) : c.json(status);
      }
      const prior = await lookupOperation(db, {
        userId,
        kind: "model-call",
        key: callId,
        intent: request,
      });
      if (prior?.kind === "conflict") return c.json({ error: "conflict" }, 409);
      if (prior?.kind === "expired") return c.json({ error: "expired" }, 410);
      if (prior) return replay(await getGeneration(db, { userId, callId }));

      if (modelId !== managedModel || request.tools) return c.json({ error: "denied" }, 403);
      if (!config || !gateway) return c.json({ error: "unavailable" }, 503);
      const model = await directory.generationModel(userId, modelId, mode);
      if (!model) return c.json({ error: "denied" }, 403);
      const reservedUsd = quoteGeneration(model, request);
      if (!reservedUsd) return c.json({ error: "denied" }, 403);
      using slot = streams.slot();
      if (!slot) return c.json({ error: "limit" }, 429);
      const result = await reserveGeneration(db, {
        userId,
        request,
        pricing: model.pricing,
        provider: managedProvider,
        reservedUsd,
        dailyLimitUsd: config.dailyLimitUsd,
        requestsPerMinute: config.requestsPerMinute,
        leaseMs: 120_000,
      });
      switch (result.kind) {
        case "conflict":
          return c.json({ error: "conflict" }, 409);
        case "expired":
          return c.json({ error: "expired" }, 410);
        case "quota-exceeded":
        case "rate-limited":
          return c.json({ error: "limit" }, 429);
        case "replay":
          return replay(result.status);
        case "created": {
          const stream = slot.create(userId, callId);
          void dispatch({ db, gateway, request, attempt: result.attempt, stream });
          return stream.stream(c, 0);
        }
      }
    },
  );
  return routes;
}
