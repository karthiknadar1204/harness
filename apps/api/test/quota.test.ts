import { expect, test } from "bun:test";
import { generationRequestSchema, inspectionOverhead } from "@repo/contracts/generations";
import { bundledCatalogue } from "@repo/models/catalogue";
import { managedModel } from "../src/services/gateway.ts";
import { quoteGeneration } from "../src/services/quota.ts";

test("a managed context reservation covers both the schema and the output allowance", () => {
  const model = bundledCatalogue().models.find((m) => m.id === managedModel);
  if (!model) throw new Error("Missing managed model.");
  const request = generationRequestSchema.parse({
    callId: "reserve",
    modelId: model.id,
    mode: "ask",
    purpose: "context",
    messages: [{ role: "user", content: "Verify checkout" }],
    maxOutputTokens: 1024,
    tools: false,
  });
  const plain = quoteGeneration(model, request);
  const structured = quoteGeneration(model, { ...request, format: "decide" });
  expect(plain).not.toBeNull();
  expect(structured).not.toBeNull();
  expect(Number(structured) - Number(plain)).toBeCloseTo(
    inspectionOverhead("decide") * Number(model.pricing.input),
    14,
  );
  const limited = { ...model, contextWindow: 1800 };
  expect(quoteGeneration(limited, request)).not.toBeNull();
  expect(quoteGeneration(limited, { ...request, format: "decide" })).toBeNull();
  expect(
    quoteGeneration({ ...model, pricing: { ...model.pricing, input: null } }, request),
  ).toBeNull();
});
