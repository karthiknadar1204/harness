import { codeCapability } from "@repo/models";
import { cacheDirectory, readCatalogue, refreshCatalogue } from "@repo/models/catalogue";
import type { ModelsCommand } from "../args.ts";
import { accountModels } from "../auth/session.ts";
import { printable } from "../render.ts";
import { loadSettings } from "../settings.ts";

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

async function loadCatalogue(kind: ModelsCommand["source"]) {
  if (kind === "account") {
    const settings = await loadSettings();
    const { source, catalogue, availability } = await accountModels(settings.profile);
    return { source, catalogue, availability };
  }
  const directory = cacheDirectory();
  const { source, catalogue } =
    kind === "refresh"
      ? await refreshCatalogue(directory).catch(async () => {
          const offline = await readCatalogue(directory);
          throw new Error(
            `Model refresh failed. Run harness models to use the ${offline.source === "cache" ? "cached" : "bundled"} catalogue.`,
          );
        })
      : await readCatalogue(directory);
  return { source, catalogue, availability: null };
}

async function catalogueView(kind: ModelsCommand["source"]) {
  const { source, catalogue, availability } = await loadCatalogue(kind);
  const models = catalogue.models.map((model) => ({
    availability: availability?.get(model.id),
    ...model,
    codeCapability: codeCapability(model),
  }));
  return { ...catalogue, source, ageMs: Math.max(0, Date.now() - catalogue.fetchedAt), models };
}

function renderTable({ models, source, ageMs }: Awaited<ReturnType<typeof catalogueView>>) {
  const width = Math.max("Model ID".length, ...models.map((model) => model.id.length));
  const account = models.some((model) => model.availability);
  function row(id: string, context: string, output: string, code: string, access: string) {
    const basic = `${id.padEnd(width)}  ${context.padStart(10)}  ${output.padStart(10)}  ${code}`;
    return account ? `${basic.padEnd(width + 37)}  ${access}` : basic;
  }
  return [
    `${models.length} language models  ·  ${source}  ·  age ${ageLabel(ageMs)}`,
    account
      ? "Account access by mode. Unknown status requires verification before use."
      : "Limits are in tokens. Tool use still requires a Code mode compatibility check.",
    "",
    row("Model ID", "Context", "Max output", "Code mode", "Ask / Plan"),
    ...models.map(({ id, contextWindow, maxOutputTokens, codeCapability, availability }) =>
      row(
        printable(id),
        tokenLimit(contextWindow),
        tokenLimit(maxOutputTokens),
        availability?.code.status ?? codeCapability,
        availability ? `${availability.ask.status} / ${availability.plan.status}` : "",
      ),
    ),
    "",
  ].join("\n");
}

export async function listModels(command: ModelsCommand) {
  const view = await catalogueView(command.source);
  process.stdout.write(command.json ? `${JSON.stringify(view)}\n` : renderTable(view));
  return 0;
}
