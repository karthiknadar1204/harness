import type { taskScope } from "../scope.ts";
import type { IndexedSource } from "./invalidate.ts";
import type { SymbolSite } from "./symbols.ts";

export type TaskScope = Awaited<ReturnType<typeof taskScope>>;
export type Candidate = {
  path: string;
  line: number;
  column: number;
  reason: string;
  version: string;
};

function words(value: string) {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 2);
}

function symbol(site: SymbolSite) {
  return site.importedName ?? site.name;
}

function resolveImport(paths: Set<string>, specifier: string) {
  if (paths.has(specifier)) return specifier;
  const stem = specifier.replace(/\.(?:[cm]?[jt]s|[jt]sx)$/i, "");
  for (const base of [stem, `${stem}/index`]) {
    for (const extension of ["ts", "tsx", "js", "jsx", "mts", "mjs", "cts", "cjs"]) {
      const path = `${base}.${extension}`;
      if (paths.has(path)) return path;
    }
  }
  return null;
}

function siteWeight(site: SymbolSite) {
  if (site.kind === "definition") return 3;
  return site.kind === "call" ? 2 : 1;
}

function fromSite(site: SymbolSite) {
  return {
    line: site.line,
    column: site.column,
    reason: `${site.kind} ${site.name}${site.importedName ? ` (${site.importedName})` : ""}`,
  };
}

export function matchingSymbols(files: IndexedSource[], term: string) {
  const found: (Candidate & { weight: number })[] = [];
  for (const { path, version, sites } of files) {
    for (const site of sites) {
      if (site.name !== term && site.importedName !== term) continue;
      found.push({ path, version, ...fromSite(site), weight: siteWeight(site) });
    }
  }
  return found.sort(
    (a, b) => b.weight - a.weight || a.path.localeCompare(b.path) || a.line - b.line,
  );
}

export function rankFiles(files: IndexedSource[], scope: TaskScope): Candidate[] {
  const terms = new Set(scope.terms.map((t) => t.toLowerCase()));
  const parts = new Set(scope.terms.flatMap(words));
  const mentioned = new Set(scope.mentioned);
  const changed = new Set(scope.changed);
  const paths = new Set(files.map(({ path }) => path));
  const dependencies = new Map<string, number>();
  const declarations = new Map<string, number>();
  const frequency = new Map<string, number>();
  for (const file of files) {
    const focus = mentioned.has(file.path) ? 3 : changed.has(file.path) ? 1 : 0;
    const directCaller = file.sites.some(
      (site) => site.kind === "call" && terms.has(symbol(site).toLowerCase()),
    );
    const names = new Set<string>();
    for (const site of file.sites) {
      const name = symbol(site);
      names.add(name);
      if (focus && site.kind === "call" && site.importedFrom) {
        const path = resolveImport(paths, site.importedFrom);
        if (path) {
          const key = `${path}:${name}`;
          dependencies.set(key, Math.max(focus, dependencies.get(key) ?? 0));
        }
      }
      if (name.length < 3 || site.kind !== "definition") continue;
      const weight = Math.max(focus, directCaller ? 2 : 0);
      if (weight > (declarations.get(name) ?? 0)) declarations.set(name, weight);
    }
    for (const name of names) frequency.set(name, (frequency.get(name) ?? 0) + 1);
  }

  const ranked: { candidate: Candidate; score: number }[] = [];
  for (const { path, version, sites, text } of files) {
    const priority = mentioned.has(path) ? 100 : changed.has(path) ? 4 : 0;
    const pathMatches = new Set(words(path).filter((word) => parts.has(word)));
    const location = {
      line: 1,
      column: 1,
      reason: mentioned.has(path) ? "mentioned" : changed.has(path) ? "changed" : "path",
    };
    let best = 0;
    for (const site of sites) {
      const name = symbol(site);
      const exact = terms.has(name.toLowerCase()) || terms.has(site.name.toLowerCase());
      const overlap = exact ? 0 : words(name).filter((word) => parts.has(word)).length;
      const weight = declarations.get(name);
      const count = frequency.get(name) ?? 0;
      const relation =
        site.kind === "definition"
          ? (dependencies.get(`${path}:${name}`) ?? 0)
          : weight && count > 1
            ? weight / Math.sqrt(count)
            : 0;
      if (!exact && !overlap && !relation) continue;
      const score = (exact ? 60 : Math.min(3, overlap) * 8) + 10 * relation + siteWeight(site) * 2;
      if (score <= best) continue;
      best = score;
      Object.assign(location, fromSite(site));
    }
    if (!best && terms.size) {
      const line = text
        .split("\n")
        .findIndex((value) =>
          value.match(/[\p{L}_][\p{L}\p{N}_]*/gu)?.some((name) => terms.has(name.toLowerCase())),
        );
      if (line >= 0) {
        best = 6;
        location.line = line + 1;
        location.reason = "literal";
      }
    }
    const score = priority + best + Math.min(pathMatches.size, 3) * 5;
    if (score) ranked.push({ score, candidate: { path, version, ...location } });
  }
  ranked.sort((a, b) => b.score - a.score || a.candidate.path.localeCompare(b.candidate.path));
  return ranked.map((item) => item.candidate);
}
