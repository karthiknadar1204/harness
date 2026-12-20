import type { Database } from "bun:sqlite";
import {
  buildContext,
  type ContextDecision,
  type ContextInput,
  continuity,
  updateSummary,
} from "@repo/context";
import type { MemoryUse } from "@repo/contracts/learning";
import {
  compactContext,
  contextHistory,
  repairEvidence,
  type SummaryScope,
  summaryState,
} from "@repo/session";
import { type ToolWorkspace, verifyEvidence } from "@repo/tools";

type Options = {
  db: Database;
  workspace: ToolWorkspace;
  scope: SummaryScope;
  activeTurnId: string;
  explicitPage: boolean;
  inputLimit: number;
};

type LessonRef = Pick<MemoryUse, "id" | "revision">;

function selected(lessons: readonly LessonRef[] | undefined, use: LessonRef) {
  return lessons?.some((item) => item.id === use.id && item.revision === use.revision);
}

export function prepareHistory({
  db,
  workspace,
  scope,
  activeTurnId,
  explicitPage,
  inputLimit,
}: Options) {
  const entries = contextHistory(db, scope);
  if (explicitPage)
    return () => ({ history: entries, plan: null, omissions: [], dependencies: [] });
  const { previous, eligible } = summaryState(db, scope);
  const size = entries.reduce(
    (total, entry) => total + Buffer.byteLength(entry.user) + Buffer.byteLength(entry.assistant),
    0,
  );
  const compact = eligible > 2 && (previous || eligible > 6 || size > inputLimit / 3);
  const saved = compact ? compactContext(db, scope, updateSummary, { activeTurnId }) : previous;
  const covered = new Set(saved?.covered.map((pair) => pair.turnId));
  const recent = entries.filter((entry) => !covered.has(entry.id));
  const keep = new Set(saved ? recent.slice(-2).map((entry) => entry.id) : []);
  const repair = repairEvidence(db, scope);

  return (lessons?: readonly LessonRef[]) => {
    const omissions: ContextDecision[] = [];
    const valid = new Set<string>();
    for (const entry of entries) {
      if (covered.has(entry.id)) {
        omissions.push({
          source: `history ${entry.id}`,
          status: "shortened",
          reason: "covered by local summary",
        });
        if (!entry.approved) continue;
      }
      if (entry.memory.some((use) => !selected(lessons, use)))
        omissions.push({
          source: `history ${entry.id}`,
          status: "omitted",
          reason: "lesson no longer selected",
        });
      else if (entry.files.every((file) => verifyEvidence(workspace, file))) valid.add(entry.id);
      else
        omissions.push({
          source: `history ${entry.id}`,
          status: "omitted",
          reason: "source changed",
        });
    }
    const plan =
      entries.findLast((entry) => entry.approved && valid.has(entry.id))?.assistant ?? null;
    const history = recent
      .filter((entry) => valid.has(entry.id))
      .map((entry) => ({ ...entry, keep: keep.has(entry.id) }));
    const requests = recent.map(({ id, user }) => ({ user, keep: keep.has(id) && valid.has(id) }));
    const text = continuity({ workspace, summary: saved?.summary ?? null, repair, requests });
    const dependencies = entries
      .filter((entry) => valid.has(entry.id))
      .flatMap((entry) => entry.memory);
    return { history, plan, omissions, dependencies, ...(text ? { continuity: text } : {}) };
  };
}

export async function buildStepContext(
  input: Omit<ContextInput, "history" | "plan" | "continuity">,
  historyForStep: ReturnType<typeof prepareHistory>,
) {
  let allowed = input.reference ? [] : (input.lessons ?? []);
  while (true) {
    const { omissions, dependencies, ...prior } = historyForStep(allowed);
    const context = await buildContext({ ...input, ...prior });
    if (dependencies.every((use) => selected(context.memory, use))) {
      return { ...context, decisions: [...omissions, ...context.decisions] };
    }
    allowed = allowed.filter((use) => selected(context.memory, use));
  }
}
