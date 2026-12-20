import { lstatSync } from "node:fs";
import { join } from "node:path";
import { fingerprint } from "@repo/contracts/operations";
import type { ProjectSource, ToolWorkspace } from "@repo/tools";
import { getGitStatus, workspaceIdentity } from "@repo/workspace";
import type { SymbolSite } from "./symbols.ts";

const dependencies = [
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
];

function revision(root: string, path: string) {
  const stat = lstatSync(join(root, path), { bigint: true, throwIfNoEntry: false });
  return stat ? [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(":") : null;
}

export async function projectVersion(workspace: ToolWorkspace) {
  const { root, identity } = workspace;
  if (workspaceIdentity(root) !== identity) throw new Error("Workspace changed.");
  const marker = lstatSync(join(root, ".git"), { bigint: true, throwIfNoEntry: false });
  const git = marker ? await getGitStatus({ root, cwd: root, kind: "git" }) : null;
  return fingerprint({
    identity,
    marker: marker ? [marker.dev, marker.ino, marker.birthtimeNs].join(":") : null,
    revision: git?.kind === "known" ? [git.head, git.branch] : null,
    dependencies: dependencies.map((path) => revision(root, path)),
  });
}

export type IndexedSource = ProjectSource & { sites: readonly SymbolSite[] };
type Cached = Pick<IndexedSource, "sites" | "version">;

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
      const cached = saved.get(file.path);
      let sites: readonly SymbolSite[] = [];
      if (supportsSymbols(file.path)) {
        if (symbols >= 150000) partial = true;
        else if (cached?.version === file.version) {
          sites = cached.sites;
          next.set(file.path, cached);
        } else {
          try {
            sites = extractSymbols(file.path, file.text);
            parsed++;
            next.set(file.path, { version: file.version, sites });
          } catch {
            partial = true;
          }
        }
        symbols += sites.length;
      }
      indexed.push({ ...file, sites });
    }
    previous = next;
    epoch = nextEpoch;
    return { indexed, parsed, partial };
  };
}
