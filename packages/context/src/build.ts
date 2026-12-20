import { type GenerationRequest, inspectionOverhead } from "@repo/contracts/generations";
import type { RecallCandidate } from "@repo/contracts/learning";
import { filterSecrets } from "@repo/policy";
import { inspectWorkspace, sourceIsCurrent, type ToolWorkspace } from "@repo/tools";
import { ProjectChanged, projectVersion, workspaceIdentity } from "@repo/workspace";
import type { Item } from "./budget.ts";
import { finalResponse } from "./instructions.ts";
import { contextManifest, type Manifest } from "./manifest.ts";
import { recallItems } from "./memory.ts";
import { prefix } from "./prefix.ts";
import { type Observation, retentionScope } from "./retention.ts";
import { formatMap, type Retrieval } from "./retrieve.ts";
import type { SelectedSkill } from "./skills.ts";
import { toolResults } from "./tool-results.ts";

export type ContextInput = {
  workspace: ToolWorkspace;
  cwd: string;
  mode: GenerationRequest["mode"];
  format?: GenerationRequest["format"];
  prompt: string;
  skill?: SelectedSkill;
  retrieval?: Retrieval;
  reference?: {
    id: string;
    role: "user" | "assistant" | "system";
    text: string;
    page: number;
    pages: number;
  };
  correction?: string;
  history: { user: string; assistant: string; id?: string; keep?: boolean }[];
  schemaTokens?: number;
  continuity?: string;
  lessons?: readonly RecallCandidate[];
  plan: string | null;
  actions: Observation[];
  contextWindow: number;
  outputTokens: number;
  signal: AbortSignal;
};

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

function previousExchanges(input: ContextInput, prompt: string, manifest: Manifest) {
  const { plan, history, reference } = input;
  const terms = new Set(keywords(prompt));
  const required: Item[] = [];
  const optional: Item[] = [];
  const seen = new Set<string>();
  const entries = history
    .map((entry, index) => {
      const user = filterSecrets(entry.user);
      const assistant = filterSecrets(entry.assistant);
      const approved = entry.assistant === plan;
      const item: Item = {
        source: `history ${entry.id ?? index + 1}`,
        role: "user",
        content: JSON.stringify({
          previousRequest: user,
          previousAnswer: approved ? { see: "approvedPlan" } : assistant,
        }),
      };
      return { item, approved, keep: entry.keep, text: `${user} ${assistant}` };
    })
    .reverse();
  for (const { item, keep } of entries) {
    if (!keep) continue;
    if (seen.has(item.content)) {
      manifest.omit(item.source, "duplicate exchange");
      continue;
    }
    manifest.budget.requireItems("Recent exchange", item);
    seen.add(item.content);
    required.unshift(item);
  }
  const continuation = /\b(it|this|that|those|these|them|continue|above)\b/i.test(prompt);
  for (const [i, { item, keep, approved, text }] of entries.entries()) {
    if (keep) continue;
    const { source } = item;
    if (reference) manifest.omit(source, "explicit page selected");
    else if (approved) manifest.omit(source, "approved plan included");
    else if (seen.has(item.content)) manifest.omit(source, "duplicate exchange");
    else if (optional.length >= 2) manifest.omit(source, "recent exchange limit");
    else if (!(i === 0 && continuation) && !keywords(text).some((word) => terms.has(word)))
      manifest.omit(source, "unrelated exchange");
    else {
      seen.add(item.content);
      optional.push(item);
    }
  }
  return { required, optional };
}

export function buildContext(input: ContextInput) {
  return assembleContext(input, { maskOlderResults: true });
}

export async function assembleContext(input: ContextInput, policy: { maskOlderResults: boolean }) {
  const { workspace, actions, contextWindow, outputTokens, signal, retrieval } = input;
  signal.throwIfAborted();
  if (workspace.identity !== workspaceIdentity(workspace.root))
    throw new Error("Workspace changed.");
  const schema = input.schemaTokens ?? (input.format ? inspectionOverhead(input.format) : 0);
  const manifest = contextManifest(contextWindow, outputTokens, schema);
  const { budget, include, omit, shorten } = manifest;
  const { items, selected, user } = prefix(input, manifest);
  const { required, optional } = previousExchanges(input, user.content, manifest);
  const scope =
    policy.maskOlderResults && actions.length > 1 ? retentionScope(input, user.content) : null;
  const observations = toolResults(actions, manifest, scope);
  const memory = recallItems(input.reference ? [] : (input.lessons ?? []), manifest);
  const mapLimit = Math.min(
    2048,
    budget.remaining(),
    Math.floor((contextWindow - outputTokens) / 10),
  );
  const map = retrieval && formatMap(retrieval, mapLimit);
  const candidates: string[] = [];
  if (map && include(map.item)) {
    items.push(map.item);
    candidates.push(...map.paths);
    if (map.paths.length < retrieval.candidates.length || retrieval.partial)
      shorten(map.item.source, "bounded repository map");
  } else if (!map && retrieval?.candidates.length) omit("repository map", "input budget");
  const prior = optional.filter(include).reverse();
  const list = await inspectWorkspace(workspace, { tool: "list", path: "." }, signal);
  const entries = filterSecrets(list.text).split("\n").slice(0, 24);
  const summary: Item = {
    source: "root listing",
    role: "user",
    content: JSON.stringify({ rootEntries: entries }),
  };
  if (include(summary)) {
    items.push(summary);
    if (list.truncated || list.text.split("\n").length > entries.length)
      shorten(summary.source, "listing limit");
  }
  const directories = entries.filter((entry) => /^(?:src|lib|test|tests|__tests__)\/$/.test(entry));
  const inspected = new Set(
    actions.flatMap((entry) => entry.result.files.map((file) => file.path)),
  );
  for (const directory of directories.slice(0, 4)) {
    const path = directory.slice(0, -1);
    const listing = await inspectWorkspace(workspace, { tool: "list", path }, signal).catch(
      () => null,
    );
    if (!listing) {
      omit(`listing ${path}`, "listing unavailable");
      continue;
    }
    const files = filterSecrets(listing.text)
      .split("\n")
      .filter((file) => !inspected.has(file))
      .slice(0, 12);
    if (!files.length) {
      omit(`listing ${path}`, "files already inspected");
      continue;
    }
    const item: Item = {
      source: `listing ${path}`,
      role: "user",
      content: JSON.stringify({ directory, entries: files }),
    };
    if (include(item)) {
      items.push(item);
      if (listing.truncated || listing.text.split("\n").length > files.length)
        shorten(item.source, "listing limit or inspected files");
    }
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
  const checked = new Map<string, string>();
  for (const file of observations.excerpts) {
    if (checked.get(file.path) === file.version) continue;
    if (!sourceIsCurrent(workspace, file)) throw new ProjectChanged("Excerpt source changed.");
    checked.set(file.path, file.version);
  }
  const task = [...memory.items, ...selected, user];
  const turn =
    memory.items.length && finalResponse(input.format)
      ? [...observations.items, ...task]
      : [...task, ...observations.items];
  return {
    ...manifest.assemble([...items, ...prior, ...required, ...turn]),
    evidence: observations.evidence,
    memory: memory.uses,
    reads: observations.reads,
    candidates,
  };
}
