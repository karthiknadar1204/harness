import { expect } from "bun:test";
import { commandEventsSchema } from "@repo/contracts/events";
import { generationEventSchema } from "@repo/contracts/generations";
import { z } from "zod";
import type { Terminal } from "../e2e/terminal.ts";
import { managedModel } from "../src/services/gateway.ts";

export async function checkManagedCli(terminal: Terminal, secrets: string[]) {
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
  return {
    key,
    generationId: provider.generationId,
    cost,
    inputTokens: finish.usage.inputTokens,
    outputTokens: finish.usage.outputTokens,
  };
}
