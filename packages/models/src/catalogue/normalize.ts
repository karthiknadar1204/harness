import { type Catalogue, catalogueSchema, type Model } from "@repo/contracts/models";
import { fingerprint } from "@repo/contracts/operations";
import { gatewayResponse, languageModel } from "./types.ts";

function milliseconds(time: number | null | undefined) {
  return time == null ? null : time * 1000;
}

function interactive(entry: unknown): Model[] {
  const row = languageModel.parse(entry);
  const { input, output } = row.modalities ?? {};
  if ((input && !input.includes("text")) || (output && !output.includes("text"))) return [];
  return [
    {
      id: row.id,
      name: row.name ?? row.id,
      owner: row.owned_by ?? row.id.slice(0, row.id.indexOf("/")),
      type: row.type,
      contextWindow: row.context_window || null,
      maxOutputTokens: row.max_tokens || null,
      modalities: { input: input ?? null, output: output ?? null },
      tags: row.tags ?? null,
      supportedParameters: row.supported_parameters ?? null,
      supportedSpecifications: row.supported_specifications ?? null,
      temperature: row.temperature ?? null,
      reasoningOptions: row.reasoning_options ?? null,
      interleaved: row.interleaved ?? null,
      pricing: {
        ...row.pricing,
        unit: "USD/token",
        input: row.pricing?.input ?? null,
        output: row.pricing?.output ?? null,
      },
      createdAt: milliseconds(row.created),
      releasedAt: milliseconds(row.released),
      deprecatedAt: row.deprecated_at ?? null,
    },
  ];
}

export function normalizeCatalogue(raw: unknown, fetchedAt: number): Catalogue {
  const { data } = gatewayResponse.parse(raw);
  const models = data
    .filter((model) => model.type === "language" && !model.id.endsWith("-batch"))
    .flatMap(interactive)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return catalogueSchema.parse({ version: 1, fetchedAt, revision: fingerprint(models), models });
}
