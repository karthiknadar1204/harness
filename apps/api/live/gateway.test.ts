import { expect, test } from "bun:test";
import { migrateAccounts } from "@repo/account-db/migrations";
import { type GenerationEvent, generationRequestSchema } from "@repo/contracts/generations";
import { fingerprint } from "@repo/contracts/operations";
import { managedProvider } from "@repo/models/provider";
import { Hono } from "hono";
import { createTerminal } from "../e2e/terminal.ts";
import { createApp } from "../src/app.ts";
import { listen } from "../src/listen.ts";
import { managedModel, managedProvider as upstream } from "../src/services/gateway.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";
import { approveTerminal } from "./approve.ts";
import { checkManagedCli } from "./managed-cli.ts";

const live = test.skipIf(process.env.HARNESS_LIVE_GATEWAY !== "1");
live(
  "real Gateway streams, cancels, reconnects and never repeats the same charge attempt",
  async () => {
    const apiKey = process.env.AI_GATEWAY_API_KEY;
    if (!apiKey) throw new Error("A live Gateway key is required.");
    const database = await createTestDatabase();
    const { db } = database;
    try {
      await migrateAccounts(db);
      const { auth, signIn, login } = await testAccounts(db, "http://localhost:3000");
      const account = await signIn("live");
      const server = listen(
        createApp({
          auth,
          db,
          generation: { apiKey, dailyLimitUsd: "0.05", requestsPerMinute: 8 },
        }),
        0,
      );
      try {
        const client = managedProvider(server.url.origin, account.token);
        const nextSession = managedProvider(
          server.url.origin,
          (await login(account.user.id)).token,
        );
        for (const scenario of ["finish", "cancel", "disconnect"]) {
          const request = generationRequestSchema.parse({
            callId: crypto.randomUUID(),
            modelId: "openai/gpt-5-mini",
            mode: "ask",
            tools: false,
            purpose: "answer",
            messages: [
              {
                role: "user",
                content:
                  scenario === "finish"
                    ? "Reply with just the word OK."
                    : "Count from 1 to 90 separated by commas.",
              },
            ],
            maxOutputTokens: 256,
          });
          const stop = new AbortController();
          const events: GenerationEvent[] = [];
          for await (const event of client.stream(request, stop.signal)) {
            events.push(event);
            if (event.type === "text" && scenario !== "finish") stop.abort(scenario);
          }
          expect(events[0]?.type).toBe("start");
          expect(events.some((e) => e.type === "text")).toBe(true);
          if (scenario === "cancel") {
            expect(events.at(-1)).toMatchObject({ type: "error", code: "cancelled" });
          } else {
            if (scenario === "disconnect") {
              const interrupted = events.pop();
              expect(interrupted).toMatchObject({ type: "error", code: "uncertain" });
              for await (const event of nextSession.reattach(
                request.callId,
                events.length,
                AbortSignal.timeout(30000),
                fingerprint(request),
              ))
                events.push(event);
            }
            expect(events.at(-1)?.type).toBe("finish");
            const replay = await Array.fromAsync(
              nextSession.stream(request, AbortSignal.timeout(15000)),
            );
            expect(replay).toEqual(events);
          }
          const status = await nextSession.status(request.callId, AbortSignal.timeout(15000));
          expect(status?.modelId).toBe(request.modelId);
          const provider = events.find((event) => event.type === "provider");
          if (!provider) throw new Error(`Missing Gateway generation ID for ${scenario}.`);
          expect(status?.generationId).toBe(provider.generationId);
          if (scenario !== "cancel") expect(status?.status).toBe("succeeded");
          expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
        }
        const usage = await client.usage(AbortSignal.timeout(15000));
        expect(usage).toHaveLength(3);
        expect(
          (await db.$client.query("SELECT COUNT(*)::int AS n FROM operation_attempts")).rows[0].n,
        ).toBe(3);
      } finally {
        await server.stop(true);
      }
    } finally {
      await database.close();
    }
  },
  120000,
);

const liveCli = test.skipIf(process.env.HARNESS_LIVE_GATEWAY_CLI !== "1");
liveCli(
  "compiled CLI replays a managed request once and shows the same generation in /usage",
  async () => {
    const apiKey = process.env.AI_GATEWAY_API_KEY;
    if (!apiKey) throw new Error("A live Gateway key is required.");
    const database = await createTestDatabase();
    const { db } = database;
    try {
      await migrateAccounts(db);
      const router = new Hono();
      const server = listen(router, 0);
      try {
        const origin = server.url.origin;
        const { auth, signIn } = await testAccounts(db, origin);
        const account = await signIn("live-cli");
        router.route(
          "/",
          createApp({
            auth,
            db,
            generation: { apiKey, dailyLimitUsd: "0.05", requestsPerMinute: 1 },
          }),
        );
        const terminal = await createTerminal(origin);
        try {
          await approveTerminal(terminal, account.headers);
          const { key, generationId, cost } = await checkManagedCli(terminal, [
            apiKey,
            account.token,
          ]);
          const client = managedProvider(origin, account.token);
          const records = await client.usage(AbortSignal.timeout(15000));
          expect(records).toHaveLength(1);
          const receipt = records[0];
          if (!receipt) throw new Error("Missing Gateway receipt.");
          expect(receipt.status).toBe("succeeded");
          expect(String(receipt.callId)).toBe(key);
          expect(String(receipt.modelId)).toBe(managedModel);
          expect(receipt.provider).toBe(upstream);
          expect(receipt.usage?.inputTokens).toBeGreaterThan(0);
          expect(receipt.usage?.outputTokens).toBeGreaterThan(0);
          expect(receipt.generationId).toBe(generationId);
          expect(receipt.usage?.costUsd).not.toBeNull();
          expect(Number(receipt.usage?.costUsd)).toBe(Number(cost));
          const attempts = await db.$client.query(
            "SELECT COUNT(*)::int AS n FROM operation_attempts",
          );
          expect(attempts.rows[0].n).toBe(1);
          const charges = await db.$client.query(
            "SELECT charge_id,amount_usd FROM generation_charges",
          );
          expect(charges.rows).toHaveLength(1);
          expect(charges.rows[0].charge_id).toBe(generationId);
          expect(Number(charges.rows[0].amount_usd)).toBe(Number(cost));
        } finally {
          await terminal.close();
        }
      } finally {
        await server.stop(true);
      }
    } finally {
      await database.close();
    }
  },
  150000,
);
