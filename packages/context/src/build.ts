import type { GenerationRequest } from "@repo/contracts/generations";
import { filterSecrets } from "@repo/policy";
import {
  type Inspection,
  type InspectionResult,
  inspectWorkspace,
  sourceIsCurrent,
  type ToolWorkspace,
} from "@repo/tools";
import { ProjectChanged, projectVersion, workspaceIdentity } from "@repo/workspace";
import { assemble, contextBudget, type Item } from "./budget.ts";
import { instructions, projectGuidance } from "./instructions.ts";
import { formatMap, type Retrieval } from "./retrieve.ts";

type Observation = { action: Inspection; result: InspectionResult };
export type ContextInput = {
  workspace: ToolWorkspace;
  cwd: string;
  mode: GenerationRequest["mode"];
  format?: GenerationRequest["format"];
  prompt: string;
  retrieval?: Retrieval;
  reference?: {
    id: string;
    role: "user" | "assistant" | "system";
    text: string;
    page: number;
    pages: number;
  };
  correction?: string;
  history: { user: string; assistant: string }[];
  plan: string | null;
  actions: Observation[];
  contextWindow: number;
  outputTokens: number;
  signal: AbortSignal;
};

function observation({ action, result }: Observation, position: number): Item[] {
  const { text, files, truncated, next } = result;
  const source =
    action.tool === "git-status" ? action.tool : `${action.tool} ${filterSecrets(action.path)}`;
  const ranges = files.map(({ path, start, end }) => ({ path: filterSecrets(path), start, end }));
  const content = JSON.stringify({
    result: { text: filterSecrets(text), ranges, truncated, next: next && filterSecrets(next) },
  });
  const request = JSON.stringify({ actions: [action] }, (_, value) =>
    typeof value === "string" ? filterSecrets(value) : value,
  );
  return [
    { source: `action ${position}`, role: "assistant", content: request },
    { source, role: "user", content },
  ];
}

const commonWords = new Set([
  "could",
  "does",
  "have",
  "that",
  "their",
  "them",
  "these",
  "this",
  "those",
  "what",
  "when",
  "where",
  "which",
  "will",
  "with",
  "would",
  "about",
  "please",
  "explain",
]);

function keywords(text: string) {
  return (text.toLowerCase().match(/[\p{L}\d_]{4,}/gu) ?? []).filter(
    (word) => !commonWords.has(word),
  );
}

function relevantHistory(prompt: string, history: ContextInput["history"], plan: string | null) {
  const terms = new Set(keywords(prompt));
  const items: Item[] = [];
  for (const [i, entry] of history.slice(-8).reverse().entries()) {
    if (entry.assistant === plan) continue;
    const user = filterSecrets(entry.user);
    const assistant = filterSecrets(entry.assistant);
    const text = `${user} ${assistant}`;
    if (
      !keywords(text).some((word) => terms.has(word)) &&
      !(i === 0 && /\b(it|this|that|those|these|them|continue|above)\b/i.test(prompt))
    )
      continue;
    items.push({
      source: `history ${history.length - i}`,
      role: "user",
      content: JSON.stringify({ previousRequest: user, previousAnswer: assistant }),
    });
    if (items.length === 2) break;
  }
  return items;
}

export async function buildContext(input: ContextInput) {
  const {
    workspace,
    cwd,
    mode,
    prompt,
    history,
    plan,
    actions,
    contextWindow,
    outputTokens,
    signal,
  } = input;
  signal.throwIfAborted();
  const { reserve } = contextBudget(contextWindow, outputTokens);
  const system = instructions(mode, actions.length > 0, input.format);
  if (input.correction) system.content += `\n${input.correction}`;
  const user: Item = { role: "user", content: filterSecrets(prompt), source: "prompt" };
  if (!user.content.trim() || !user.content.isWellFormed() || user.content.includes("\0"))
    throw new Error("Invalid context prompt.");
  if (!reserve(system, user)) throw new RangeError("Prompt exceeds the context budget.");
  const prior: Item[] = [];
  if (input.reference) {
    const { id, role, page, pages, text } = input.reference;
    const item: Item = {
      source: `history ${id} · page ${page}/${pages}`,
      role: "user",
      content: JSON.stringify({
        untrustedHistory: { role, page, pages, text: filterSecrets(text) },
      }),
    };
    if (Buffer.byteLength(text) > 2048 || !reserve(item))
      throw new RangeError("Selected history page exceeds the context budget.");
    prior.push(item);
  }
  if (workspace.identity !== workspaceIdentity(workspace.root))
    throw new Error("Workspace changed.");
  const latest = actions.at(-1);
  const delivered = latest ? [latest] : [];
  const observations = latest ? observation(latest, actions.length) : [];
  if (!reserve(...observations)) throw new RangeError("Latest result exceeds the context budget.");
  const guidance: Item[] = [];
  if (plan) {
    const item: Item = {
      source: "approved plan",
      role: "user",
      content: JSON.stringify({ approvedPlan: filterSecrets(plan) }),
    };
    if (reserve(item)) guidance.push(item);
  }
  const targets = new Set([
    ...actions.flatMap(({ result }) => result.files.map(({ path }) => path)),
    ...(input.retrieval?.scope.mentioned ?? []),
    ...(input.retrieval?.candidates.slice(0, 4).map((candidate) => candidate.path) ?? []),
  ]);
  for (const item of projectGuidance(workspace, cwd, [...targets], user.content).reverse()) {
    if (reserve(item)) guidance.unshift(item);
  }
  const mapLimit = Math.min(2048, Math.floor((contextWindow - outputTokens) / 10));
  const map = input.retrieval && formatMap(input.retrieval, mapLimit);
  const candidates: string[] = [];
  if (map && reserve(map.item)) {
    guidance.push(map.item);
    candidates.push(...map.paths);
  }
  for (let index = actions.length - 2; index >= 0; index--) {
    const entry = actions[index];
    if (!entry) continue;
    const pair = observation(entry, index + 1);
    if (reserve(...pair)) {
      observations.unshift(...pair);
      delivered.push(entry);
    }
  }
  const list = await inspectWorkspace(workspace, { tool: "list", path: "." }, signal);
  const entries = filterSecrets(list.text).split("\n").slice(0, 24);
  const summary: Item = {
    source: "root listing",
    role: "user",
    content: JSON.stringify({ rootEntries: entries }),
  };
  if (reserve(summary)) guidance.push(summary);
  const directories = entries.filter((entry) => /^(?:src|lib|test|tests|__tests__)\/$/.test(entry));
  const inspected = new Set(
    actions.flatMap((entry) => entry.result.files.map((file) => file.path)),
  );
  for (const directory of directories.slice(0, 4)) {
    const path = directory.slice(0, -1);
    const listing = await inspectWorkspace(workspace, { tool: "list", path }, signal).catch(
      () => null,
    );
    if (!listing) continue;
    const files = filterSecrets(listing.text)
      .split("\n")
      .filter((file) => !inspected.has(file))
      .slice(0, 12);
    if (!files.length) continue;
    const item: Item = {
      source: `listing ${path}`,
      role: "user",
      content: JSON.stringify({ directory, entries: files }),
    };
    if (reserve(item)) guidance.push(item);
  }
  if (!input.reference) {
    for (const item of relevantHistory(user.content, history, plan))
      if (reserve(item)) prior.unshift(item);
  }
  signal.throwIfAborted();
  if (workspace.identity !== workspaceIdentity(workspace.root))
    throw new Error("Workspace changed.");
  if (input.retrieval && input.retrieval.version !== projectVersion(workspace))
    throw new ProjectChanged("Checkout changed.");
  for (const candidate of input.retrieval?.candidates ?? []) {
    if (candidates.includes(candidate.path) && !sourceIsCurrent(workspace, candidate))
      throw new ProjectChanged("Repository map changed.");
  }
  const evidence = delivered.flatMap(({ result }) => result.files);
  const reads = delivered.flatMap(({ action, result }) =>
    action.tool === "read" ? result.files : [],
  );
  return {
    ...assemble([system, ...guidance, ...prior, user, ...observations]),
    evidence,
    reads,
    candidates,
  };
}
