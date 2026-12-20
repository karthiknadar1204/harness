import { fingerprint } from "@repo/contracts/operations";
import type { ProjectSource } from "@repo/tools";
import type { SymbolSite } from "./symbols.ts";

export type IndexedSource = ProjectSource & { sites: readonly SymbolSite[] };
type Cached = Pick<IndexedSource, "sites" | "version"> & { partial: boolean };

export function createSymbolIndex() {
  let epoch = "";
  let previous = new Map<string, Cached>();
  return async (files: ProjectSource[], version: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    const { extractSymbols, supportsSymbols } = await import("./symbols.ts");
    const manifests = files
      .filter((f) => /(^|\/)(?:package|[jt]sconfig)\.json$/.test(f.path))
      .map((f) => f.version)
      .sort();
    const nextEpoch = fingerprint([version, manifests]);
    const saved = epoch === nextEpoch ? previous : new Map<string, Cached>();
    const next = new Map<string, Cached>();
    const indexed: IndexedSource[] = [];
    let parsed = 0;
    let symbols = 0;
    let partial = false;
    for (const [i, file] of files.entries()) {
      if (i % 32 === 31) await Bun.sleep(0);
      signal.throwIfAborted();
      const current: IndexedSource = { ...file, sites: [] };
      indexed.push(current);
      if (!supportsSymbols(file.path)) continue;
      if (symbols >= 150000) {
        partial = true;
        continue;
      }
      let entry = saved.get(file.path);
      if (entry?.version !== file.version) {
        try {
          entry = { version: file.version, ...extractSymbols(file.path, file.text) };
          parsed++;
        } catch {
          partial = true;
          continue;
        }
      }
      current.sites = entry.sites;
      partial ||= entry.partial;
      symbols += entry.sites.length;
      next.set(file.path, entry);
    }
    previous = next;
    epoch = nextEpoch;
    return { indexed, parsed, partial };
  };
}
