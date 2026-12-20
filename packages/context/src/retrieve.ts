import { filterSecrets } from "@repo/policy";
import {
  collectSources,
  projectDiagnostics,
  sourceIsCurrent,
  type ToolWorkspace,
} from "@repo/tools";
import { ProjectChanged, projectVersion } from "@repo/workspace";
import { estimate, type Item } from "./budget.ts";
import { createSymbolIndex } from "./index/invalidate.ts";
import { type Candidate, matchingSymbols, rankFiles, type TaskScope } from "./index/map.ts";
import { taskScope } from "./scope.ts";

export type Retrieval = {
  version: string;
  scope: TaskScope;
  candidates: Candidate[];
  scanned: number;
  parsed: number;
  partial: boolean;
};

export function createRetrieval(workspace: ToolWorkspace) {
  const index = createSymbolIndex();

  async function gather(scope: TaskScope, version: string, signal: AbortSignal) {
    const { files, partial } = await collectSources(
      workspace,
      [...scope.mentioned, ...scope.changed],
      signal,
    );
    const result = await index(files, version, signal);
    return {
      indexed: result.indexed,
      parsed: result.parsed,
      scanned: files.length,
      partial: partial || result.partial,
    };
  }

  function verified(result: Retrieval, signal: AbortSignal) {
    signal.throwIfAborted();
    if (result.version !== projectVersion(workspace))
      throw new ProjectChanged("Checkout changed during search. Try again.");
    const checked = new Set<string>();
    for (const candidate of result.candidates) {
      signal.throwIfAborted();
      if (checked.has(candidate.path)) continue;
      if (!sourceIsCurrent(workspace, candidate))
        throw new ProjectChanged("Source changed during search. Try again.");
      checked.add(candidate.path);
    }
    return result;
  }

  async function map(cwd: string, prompt: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const version = projectVersion(workspace);
    const scope = await taskScope(workspace, cwd, prompt, signal);
    const { indexed, ...stats } = await gather(scope, version, signal);
    const ranked = rankFiles(indexed, scope);
    const focus = [...scope.mentioned, ...scope.changed].find((path) =>
      /\.[cm]?[jt]sx?$/i.test(path),
    );
    const target = focus && indexed.find((file) => file.path === focus);
    if (target) {
      const problems = await projectDiagnostics(indexed, target.path, signal);
      const first = problems[0];
      if (first) {
        const i = ranked.findIndex((c) => c.path === target.path);
        if (i >= 0) ranked.splice(i, 1);
        ranked.unshift({
          path: target.path,
          version: target.version,
          line: first.line,
          column: first.column,
          reason: `TS${first.code} ${first.message}`,
        });
      }
    }
    const candidates = ranked.slice(0, 32);
    return verified(
      {
        scope,
        version,
        candidates,
        ...stats,
        partial: stats.partial || ranked.length > candidates.length,
      },
      signal,
    );
  }

  async function symbols(name: string, signal: AbortSignal) {
    if (!name || name.length > 128 || /\s/u.test(name) || filterSecrets(name) !== name)
      throw new Error("Use a single symbol name.");
    signal.throwIfAborted();
    const version = projectVersion(workspace);
    const scope = { changed: [], mentioned: [], terms: [name] };
    const { indexed, ...stats } = await gather(scope, version, signal);
    const found = matchingSymbols(indexed, name);
    const candidates = found.slice(0, 100);
    return verified(
      {
        scope,
        version,
        candidates,
        ...stats,
        partial: stats.partial || found.length > candidates.length,
      },
      signal,
    );
  }

  return { map, symbols };
}

export type ProjectRetrieval = ReturnType<typeof createRetrieval>;

export function formatMap(retrieval: Retrieval, tokenLimit: number) {
  const entries: Omit<Candidate, "version">[] = [];
  const paths: string[] = [];
  let output: { item: Item; tokens: number; paths: string[] } | null = null;
  for (const { path, line, column, reason } of retrieval.candidates) {
    const entry = { path, line, column, reason };
    const content = JSON.stringify({
      repositoryCandidates: [...entries, entry],
      partial: retrieval.partial || entries.length + 1 < retrieval.candidates.length,
    });
    const item: Item = { role: "user", source: "repository map", content };
    const tokens = estimate(item);
    if (tokens > tokenLimit) continue;
    entries.push(entry);
    paths.push(path);
    output = { item, tokens, paths };
  }
  return output;
}
