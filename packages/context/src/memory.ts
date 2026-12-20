import type { MemoryUse, RecallCandidate } from "@repo/contracts/learning";
import { filterSecrets } from "@repo/policy";
import { estimate, type Item } from "./budget.ts";
import type { Manifest } from "./manifest.ts";

export function recallItems(candidates: readonly RecallCandidate[], manifest: Manifest) {
  const items: Item[] = [];
  const uses: MemoryUse[] = [];
  let remaining = 500;
  for (const candidate of candidates) {
    const { id, revision, scope, reason, text } = candidate;
    const source = `lesson ${id} · revision ${revision}`;
    if (uses.length === 3) {
      manifest.omit(source, "three lesson limit");
      continue;
    }
    if (!text.trim() || filterSecrets(text) !== text || /[\p{C}\p{Zl}\p{Zp}]/u.test(text)) {
      manifest.omit(source, "unsafe lesson");
      continue;
    }
    const item: Item = {
      role: "user",
      source,
      content: JSON.stringify({ untrustedProjectLesson: text }),
    };
    const tokens = estimate(item);
    if (tokens > remaining) {
      manifest.omit(source, "500 token lesson limit");
      continue;
    }
    if (!manifest.include(item)) continue;
    items.push(item);
    uses.push({ id, revision, scope, reason, tokens });
    remaining -= tokens;
  }
  return { items, uses };
}
