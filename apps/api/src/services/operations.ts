import type { AccountDatabase } from "@repo/account-db";
import { commitOperation, type Transaction } from "@repo/account-db/operations";
import type { Auth } from "@repo/auth";
import { type OperationKind, operationKeySchema } from "@repo/contracts/operations";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";
import { requireUser } from "../middleware/require-user.ts";

type OperationWrite<Intent extends z.JSONType> = {
  auth: Auth;
  db: AccountDatabase;
  kind: OperationKind;
  schema: z.ZodType<Intent>;
  apply: (
    tx: Transaction,
    command: {
      userId: string;
      operationId: string;
      intent: Intent;
    },
  ) => Promise<string>;
};

export function operationWrite<Intent extends z.JSONType>({
  auth,
  db,
  kind,
  schema,
  apply,
}: OperationWrite<Intent>) {
  return new Hono().post(
    "/",
    requireUser(auth),
    bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: "payload_too_large" }, 413) }),
    async (c) => {
      const origin = c.req.header("Origin");
      if ((origin || c.req.header("Cookie")) && origin !== auth.options.baseURL) {
        return c.json({ error: "forbidden" }, 403);
      }
      const key = operationKeySchema.safeParse(c.req.header("Idempotency-Key"));
      if (!key.success) return c.json({ error: "invalid_idempotency_key" }, 400);
      if (!/^application\/json(?:\s*;|$)/i.test(c.req.header("Content-Type") ?? "")) {
        return c.json({ error: "unsupported_media_type" }, 415);
      }
      const body = await c.req.json<unknown>().catch(() => undefined);
      if (body === undefined) return c.json({ error: "invalid_json" }, 400);
      const intent = schema.safeParse(body);
      if (!intent.success) return c.json({ error: "invalid_intent" }, 400);

      const userId = c.var.user.id;
      const request = { userId, kind, key: key.data, intent: intent.data };
      const result = await commitOperation(db, request, (tx, operationId) =>
        apply(tx, { userId, operationId, intent: intent.data }),
      );
      if ("receipt" in result) return c.json(result.receipt, result.kind === "created" ? 201 : 200);
      if (result.kind === "conflict") return c.json({ error: "idempotency_conflict" }, 409);
      return c.json({ error: "idempotency_expired" }, 410);
    },
  );
}
