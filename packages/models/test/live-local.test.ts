import { expect, test } from "bun:test";
import { type GenerationEvent, generationRequestSchema } from "@repo/contracts/generations";
import { localProvider } from "../src/provider.ts";

const endpoint = process.env.HARNESS_TEST_LOCAL_URL;
const modelId = process.env.HARNESS_TEST_LOCAL_MODEL;

if (endpoint || modelId) {
  if (!endpoint || !modelId)
    throw new Error("Set both HARNESS_TEST_LOCAL_URL and HARNESS_TEST_LOCAL_MODEL.");
  const provider = localProvider(endpoint);
  for (const reason of ["complete", "cancel", "disconnect"] as const) {
    test(`local inference stream handles ${reason}`, async () => {
      const controller = new AbortController();
      const request = generationRequestSchema.parse({
        callId: crypto.randomUUID(),
        modelId,
        mode: "ask",
        purpose: "answer",
        tools: false,
        messages: [{ role: "user", content: "Please count from 1 to 100 in order." }],
        maxOutputTokens: 32,
      });
      const events: GenerationEvent[] = [];
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
      for await (const event of provider.stream(request, signal)) {
        events.push(event);
        if (reason !== "complete" && event.type === "text") controller.abort(reason);
      }
      expect(events[0]?.type).toBe("start");
      expect(events.some((event) => event.type === "text")).toBe(true);
      expect(
        events.every((event, index) => event.callId === request.callId && event.seq === index + 1),
      ).toBe(true);
      expect(
        events.filter((event) => event.type === "error" || event.type === "finish"),
      ).toHaveLength(1);
      const last = events.at(-1);
      if (reason === "complete") expect(last?.type).toBe("finish");
      else
        expect(last).toMatchObject({
          type: "error",
          code: reason === "cancel" ? "cancelled" : "uncertain",
        });
    }, 35000);
  }
}
