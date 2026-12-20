import { expect, test } from "bun:test";
import { migrateAccounts } from "@repo/account-db/migrations";
import { finishGeneration, getGeneration, reserveGeneration } from "@repo/account-db/usage";
import { generationRequestSchema } from "@repo/contracts/generations";
import {
  gatewaySession,
  managedGateway,
  managedModel,
  managedProvider,
  streamGateway,
} from "../src/services/gateway.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";

const live = test.skipIf(process.env.HARNESS_LIVE_RECEIPT !== "1");

live(
  "a lost stream receipt can be recovered from real Gateway logs exactly once",
  async () => {
    const key = process.env.AI_GATEWAY_API_KEY;
    if (!key) throw new Error("A live Gateway key is required.");
    const database = await createTestDatabase();
    const { db } = database;
    try {
      await migrateAccounts(db);
      const { signIn } = await testAccounts(db, "http://localhost:3000");
      const userId = (await signIn("recovery")).user.id;
      const request = generationRequestSchema.parse({
        callId: crypto.randomUUID(),
        modelId: managedModel,
        mode: "ask",
        purpose: "answer",
        tools: false,
        maxOutputTokens: 128,
        messages: [{ role: "user", content: "Reply only with OK." }],
      });
      const call = await reserveGeneration(db, {
        request,
        userId,
        pricing: { unit: "USD/token", input: "0.00000025", output: "0.000002" },
        provider: managedProvider,
        reservedUsd: "0.01",
        requestsPerMinute: 1,
        leaseMs: 120_000,
      });
      if (call.kind !== "created") throw new Error(call.kind);
      const { attempt } = call;
      const ids = new Set<string>();
      const output: string[] = [];
      const { usage } = await streamGateway({
        gateway: managedGateway(key),
        request,
        signal: AbortSignal.timeout(90_000),
        sessionId: gatewaySession(attempt),
        async identify(id) {
          ids.add(id);
        },
        text: (text) => output.push(text),
      });
      expect(ids.size).toBe(1);
      expect(output.join("")).toContain("OK");
      expect(
        await finishGeneration(db, attempt, {
          status: "uncertain",
          provider: managedProvider,
          generationId: null,
          usage: null,
        }),
      ).toBe(true);
      const ref = { userId, callId: request.callId };
      expect(await getGeneration(db, ref)).toMatchObject({ generationId: null, usage: null });

      const connection = db.$client.options.connectionString;
      if (!connection) throw new Error("Missing isolated connection.");
      async function recover() {
        const child = Bun.spawn([process.execPath, "run", "receipts:recover", attempt.id], {
          cwd: new URL("../", import.meta.url).pathname,
          env: { ...process.env, DATABASE_URL: connection },
          stdout: "pipe",
          stderr: "ignore",
        });
        const result = await child.stdout.text();
        await child.exited;
        return result.trim();
      }
      const deadline = Date.now() + 60_000;
      let result = await recover();
      while (result.includes("unmatched") && Date.now() < deadline) {
        await Bun.sleep(3000);
        result = await recover();
      }
      expect(result).toBe("Receipt recovery: settled.");
      expect(await recover()).toBe("Receipt recovery: already-settled.");
      expect(await getGeneration(db, ref)).toMatchObject({
        generationId: [...ids][0],
        status: "uncertain",
        usage: {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd,
        },
      });
      const charges = await db.$client.query("SELECT reconciled FROM generation_charges");
      expect(charges.rows).toEqual([{ reconciled: true }]);
    } finally {
      await database.close();
    }
  },
  210_000,
);
