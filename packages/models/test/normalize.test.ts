import { expect, test } from "bun:test";
import { catalogueSchema, modelIdSchema } from "@repo/contracts/models";
import { codeCapability } from "../src/capabilities.ts";
import { normalizeCatalogue } from "../src/catalogue/normalize.ts";
import snapshot from "../src/catalogue/snapshot.json" with { type: "json" };

const item = { id: "creator/model", type: "language" };
const normalize = (...data: unknown[]) => normalizeCatalogue({ object: "list", data }, 1000);

test("only interactive text models survive discovery and only public data survives validation", () => {
  const result = normalize(
    {
      ...item,
      model_eligibility: { status: "eligible" },
      owner_secret: "private",
      tags: ["tool-use"],
    },
    { ...item, id: "other/model-batch" },
    { ...item, id: "other/model", type: "image" },
    { ...item, id: "other/voice", modalities: { input: ["audio"], output: ["text"] } },
    { ...item, id: "other/tool", modalities: { output: ["image"] } },
  );
  expect(result.models.map((m) => m.id)).toEqual([modelIdSchema.parse(item.id)]);
  expect(JSON.stringify(result)).not.toContain("private");
  expect(result.models[0]).not.toHaveProperty("model_eligibility");
  expect(result.models.map(codeCapability)).toEqual(["unverified"]);
});

test("missing capabilities, limits and prices stay unknown while zero cost remains explicit", () => {
  const catalogue = normalize({ ...item, context_window: 0, pricing: { input: "0" } });
  expect(catalogue.models[0]).toMatchObject({
    owner: "creator",
    contextWindow: null,
    maxOutputTokens: null,
    modalities: { input: null, output: null },
    pricing: { unit: "USD/token", input: "0", output: null },
  });
  expect(catalogue.models.map(codeCapability)).toEqual(["unknown"]);
  expect(normalize({ ...item, tags: [] }).models.map(codeCapability)).toEqual(["unsupported"]);
  expect(
    normalize({ ...item, tags: ["tool-use"], supported_parameters: ["stop"] }).models.map(
      codeCapability,
    ),
  ).toEqual(["unsupported"]);
});

test("preserves tier boundaries, precise prices, modalities and provider controls", () => {
  const pricing = {
    input: "0.000000000001",
    output: "0.000010",
    input_cache_read: "0.000000001",
    input_tiers: [
      { max: 272001, cost: "0.000001" },
      { min: 272001, cost: "0.000003" },
    ],
    regional: { eu: { input: "0.000000000002" } },
    service_tiers: {
      priority: { output: "0.000012", long_context: { threshold: 25000, output: "0.000024" } },
    },
  };
  const entry = {
    ...item,
    created: 123,
    released: 567,
    temperature: false,
    context_window: 128000,
    max_tokens: 128000,
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
    modalities: { input: ["text", "image"], output: ["text"] },
    supported_parameters: ["stop"],
    pricing,
  };
  const { models } = normalize(entry);
  expect(models[0]).toMatchObject({
    createdAt: 123000,
    releasedAt: 567000,
    temperature: false,
    contextWindow: 128000,
    maxOutputTokens: 128000,
    reasoningOptions: entry.reasoning_options,
    modalities: entry.modalities,
    supportedParameters: ["stop"],
    pricing: { ...pricing, unit: "USD/token" },
  });
});

test("empty, duplicated, malformed and inconsistent catalogues are rejected", () => {
  for (const data of [
    [],
    [item, item],
    [{ ...item, type: "speech" }],
    [{ ...item, pricing: { input: -1 } }],
    [{ ...item, context_window: -1 }],
    [{ ...item, id: "bad\n/id" }],
    [item, { type: "language" }],
  ]) {
    expect(() => normalize(...data)).toThrow();
  }
  const other = { ...item, id: "a/model" };
  const first = normalize(item, other);
  const second = normalizeCatalogue({ object: "list", data: [other, item] }, 3000);
  expect(second.revision).toBe(first.revision);
  first.models.pop();
  expect(catalogueSchema.safeParse(first).success).toBe(false);
});

test("the built-in offline catalogue has a verified revision and a usable default", () => {
  const bundled = catalogueSchema.parse(snapshot);
  expect(
    bundled.models.some(
      (m) => m.id === "openai/gpt-5-mini" && m.contextWindow && m.maxOutputTokens,
    ),
  ).toBe(true);
});
