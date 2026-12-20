import type { Database } from "bun:sqlite";
import { filterSecrets } from "@repo/policy";
import { immediate, readTransaction, requireScope } from "@repo/session";
import type { ToolWorkspace } from "@repo/tools";
import { applicable, requireWorkspace } from "./invalidate.ts";
import { approved, type Lesson, revisions } from "./store.ts";

export function suppressedTopics(db: Database): ReadonlySet<string> {
  requireScope(db, "project");
  const rows = db
    .query<{ topic: string }, []>(`
    SELECT t.topic FROM memory_topics t JOIN memory_revisions r ON r.id=t.id
    WHERE r.status='suppressed'
  `)
    .all();
  return new Set(rows.map((row) => row.topic));
}

export function selectedLesson(
  db: Database,
  workspace: ToolWorkspace,
  id: string,
  revision: number | null,
) {
  return immediate(db, () => {
    requireScope(db, "project");
    if (!db.query("SELECT 1 FROM learning_settings WHERE id=1 AND recall=1").get()) return null;
    requireWorkspace(workspace);
    const lesson = revisions(db, id).find((row) => row.status === "approved");
    if (!lesson || (revision !== null && revision !== lesson.revision)) return null;
    return applicable(db, workspace, lesson, null) ? lesson : null;
  });
}

const generic = new Set(
  "and are bun can changes change check checks code does explain file files find fix for from has have how inspect into its now only please read review run should show src spec test tests that the this use used value verify was what when where which why with work you your".split(
    " ",
  ),
);

const reviewWords = new Set(
  "added after changed passed removed replaced these together verified".split(" "),
);

function words(input: string) {
  const words =
    input
      .normalize("NFKC")
      .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
      .toLowerCase()
      .match(/\p{L}[\p{L}\d]{2,}/gu) ?? [];
  return new Set(
    words.filter((word) => !generic.has(word)).map((word) => word.replace(/(?<=\p{L}{4})s$/u, "")),
  );
}

function rank(lesson: Lesson, query: string, terms: Set<string>) {
  const { files, checks } = lesson.evidence;
  const paths = [...files, ...checks].map((file) => file.path);
  const path = paths.find((path) => query.includes(path.toLowerCase()));
  const evidence = words([...paths, ...checks.map((test) => test.name)].join(" "));
  const prose = words(lesson.text);
  const matches = [...terms].filter(
    (term) => evidence.has(term) || (!reviewWords.has(term) && prose.has(term)),
  );
  if (!path && !matches.length) return null;
  return {
    ...lesson,
    reason: path ? `Matched file ${path}` : `Matched terms: ${matches.slice(0, 4).join(", ")}`,
    score: (path ? 1 : 0) + matches.length / Math.max(1, terms.size),
  };
}

export function search(
  db: Database,
  workspace: ToolWorkspace,
  query: string,
  projectId: string | null,
  excludedTopics?: ReadonlySet<string>,
) {
  const transaction = projectId === null ? immediate : readTransaction;
  return transaction(db, () => {
    requireScope(db, "project");
    if (!db.query("SELECT 1 FROM learning_settings WHERE id=1 AND recall=1").get()) return [];
    requireWorkspace(workspace);
    const prompt = filterSecrets(query);
    const terms = words(prompt);
    const lower = prompt.toLowerCase();
    const result = [];
    for (const lesson of approved(db, projectId)) {
      if (excludedTopics?.has(lesson.topic)) continue;
      if (!applicable(db, workspace, lesson, projectId)) continue;
      const match = rank(lesson, lower, terms);
      if (match) result.push(match);
    }
    requireWorkspace(workspace);
    return result
      .sort((a, b) => b.score - a.score || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .slice(0, 3);
  });
}
