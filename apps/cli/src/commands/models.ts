import { codeCapability } from "@repo/models";
import { cacheDirectory, readCatalogue, refreshCatalogue } from "@repo/models/catalogue";
import type { ModelsCommand } from "../args.ts";
import { printable } from "../render.ts";

function ageLabel(ageMs: number) {
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return "<1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h` : `${Math.floor(hours / 24)} d`;
}

function tokenLimit(count: number | null) {
  return count === null ? "unknown" : count.toLocaleString("en-US");
}

async function catalogueView(refresh: boolean) {
  const directory = cacheDirectory();
  const { source, catalogue } = refresh
    ? await refreshCatalogue(directory).catch(async () => {
        const offline = await readCatalogue(directory);
        throw new Error(
          `Model refresh failed. Run harness models to use the ${offline.source === "cache" ? "cached" : "bundled"} catalogue.`,
        );
      })
    : await readCatalogue(directory);
  const models = catalogue.models.map((model) => ({
    ...model,
    codeCapability: codeCapability(model),
  }));
  return { ...catalogue, source, ageMs: Math.max(0, Date.now() - catalogue.fetchedAt), models };
}

function renderTable({ models, source, ageMs }: Awaited<ReturnType<typeof catalogueView>>) {
  const width = Math.max("Model ID".length, ...models.map((model) => model.id.length));
  const row = (id: string, context: string, output: string, code: string) =>
    `${id.padEnd(width)}  ${context.padStart(10)}  ${output.padStart(10)}  ${code}`;
  return [
    `${models.length} language models  ·  ${source}  ·  age ${ageLabel(ageMs)}`,
    "Limits are in tokens. Tool use still requires a Code mode compatibility check.",
    "",
    row("Model ID", "Context", "Max output", "Code mode"),
    ...models.map((model) =>
      row(
        printable(model.id),
        tokenLimit(model.contextWindow),
        tokenLimit(model.maxOutputTokens),
        model.codeCapability,
      ),
    ),
    "",
  ].join("\n");
}

export async function listModels(command: ModelsCommand) {
  const view = await catalogueView(command.refresh);
  process.stdout.write(command.json ? `${JSON.stringify(view)}\n` : renderTable(view));
  return 0;
}
