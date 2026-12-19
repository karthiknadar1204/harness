import { expect, test } from "bun:test";
import { migrateAccounts } from "@repo/account-db/migrations";
import { commandEventsSchema } from "@repo/contracts/events";
import {
  type GenerationEvent,
  generationEventSchema,
  generationRequestSchema,
} from "@repo/contracts/generations";
import { fingerprint } from "@repo/contracts/operations";
import { managedProvider } from "@repo/models/provider";
import { Hono } from "hono";
import { z } from "zod";
import { createTerminal, type Terminal } from "../e2e/terminal.ts";
import { createApp } from "../src/app.ts";
import { listen } from "../src/listen.ts";
import { managedModel, managedProvider as upstream } from "../src/services/gateway.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";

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

async function approveTerminal(terminal: Terminal, headers: Headers) {
  const { code, child, stderr } = await terminal.login();
  const device = `${terminal.origin}/api/auth/device`;
  try {
    const claim = await fetch(`${device}?user_code=${code}`, { headers });
    expect(claim.ok).toBe(true);
    const approval = new Headers(headers);
    approval.set("content-type", "application/json");
    const response = await fetch(`${device}/approve`, {
      method: "POST",
      headers: approval,
      body: JSON.stringify({ userCode: code }),
    });
    expect(response.ok).toBe(true);
    expect(await child.exited).toBe(0);
    expect((await stderr).length).toBe(0);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}

async function checkManagedCli(terminal: Terminal, secrets: string[]) {
  async function command(key: string, input: string) {
    const args = [
      "exec",
      "--json",
      "--trust-root",
      terminal.project,
      "--request-id",
      key,
      "--provider",
      "managed",
      "--model",
      managedModel,
      input,
    ];
    const result = await terminal.capture(args, terminal.origin, null);
    const output = result.stdout + result.stderr;
    if (secrets.some((secret) => output.includes(secret)))
      throw new Error("Secret exposed in CLI output.");
    expect(result.exit).toBe(0);
    expect(result.stderr.length).toBe(0);
    return result.stdout
      .trimEnd()
      .split("\n")
      .map((line): unknown => JSON.parse(line));
  }
  const key = crypto.randomUUID();
  const prompt = "Reply with just the word OK.";
  const first = await command(key, prompt);
  const frame = z.looseObject({ version: z.literal(1) });
  const events = first.map((raw, index) => {
    const { version: _, ...fields } = frame.parse(raw);
    const event = generationEventSchema.parse(fields);
    expect(event.seq).toBe(index + 1);
    expect(String(event.callId)).toBe(key);
    return event;
  });
  expect(events[0]?.type).toBe("start");
  expect(
    events
      .filter((event) => event.type === "text")
      .map((event) => event.text)
      .join("")
      .trim(),
  ).toContain("OK");
  expect(await command(key, prompt)).toEqual(first);
  const reportKey = crypto.randomUUID();
  const [start, report, end] = commandEventsSchema.parse(await command(reportKey, "/usage"));
  expect(start.command).toBe("usage");
  expect(String(start.requestId)).toBe(reportKey);
  expect(end.outcome).toBe("success");
  if (report.type !== "message") throw new Error("Missing CLI usage report.");
  expect(report.text).toContain("Recent model calls");
  expect(report.text).toContain("managed · ");
  expect(report.text).toContain(`${managedModel} · answer · succeeded`);
  expect(report.text).toContain(key);
  const provider = events.find((event) => event.type === "provider");
  if (!provider) throw new Error("Missing Gateway generation ID on CLI stream.");
  expect(provider.generationId).toMatch(/^gen[_-]/);
  const finish = events.at(-1);
  if (finish?.type !== "finish") throw new Error("Missing CLI finish event.");
  const cost = finish.usage.costUsd;
  if (cost === null) throw new Error("Missing Gateway cost in CLI finish event.");
  expect(report.text).toContain(`$${cost} USD`);
  expect(report.text).toContain(
    `${finish.usage.inputTokens} in / ${finish.usage.outputTokens} out`,
  );
  return { key, generationId: provider.generationId, cost };
}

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
