import type { Database } from "bun:sqlite";
import { discardMigrationBackups, immediate } from "@repo/session";
import type { ToolWorkspace } from "@repo/tools";
import { current, requireWorkspace } from "./invalidate.ts";
import { append, changeStatus, duplicate, type Lesson, revisions } from "./store.ts";
import { validateLesson } from "./validate.ts";

export type Decision = {
  expectedRevision: number;
  expectedStatus: Lesson["status"];
} & (
  | { kind: "approve" | "reject" | "suppress" | "expire" | "delete" }
  | { kind: "edit"; text: string }
  | { kind: "rollback"; revision: number }
  | { kind: "expand"; projectId: string }
);

function requireCurrent(workspace: ToolWorkspace, lesson: Lesson) {
  requireWorkspace(workspace);
  if (!current(workspace, lesson))
    throw new Error("The files or checks changed. Verify the fix again.");
}

function withdraw(db: Database, history: Lesson[], lesson: Lesson, kind: "delete" | "suppress") {
  const selected =
    history.find(
      (entry) =>
        entry.status === "pending" || entry.status === "approved" || entry.status === "suppressed",
    ) ?? history[0];
  if (selected !== lesson) throw new Error("A newer revision exists. Review it first.");
  discardMigrationBackups(db);
  if (kind === "delete") {
    db.exec("PRAGMA secure_delete=ON");
    db.run("DELETE FROM memory_topics WHERE id=?", [lesson.id]);
    return null;
  }
  for (const entry of history) {
    if (entry.revision !== lesson.revision && entry.status === "approved")
      changeStatus(db, entry, "suppressed");
  }
  return changeStatus(db, lesson, "suppressed");
}

export function decide(
  db: Database,
  workspace: ToolWorkspace,
  id: string,
  decision: Decision,
): Lesson | null {
  return immediate(db, () => {
    const history = revisions(db, id);
    const lesson = history.find((entry) => entry.revision === decision.expectedRevision);
    if (!lesson || lesson.status !== decision.expectedStatus)
      throw new Error("Lesson changed. Review it again.");
    const active = history.find((entry) => entry.status === "approved");
    const pending = history.find((entry) => entry.status === "pending");
    const { kind } = decision;
    if (kind === "delete" || kind === "suppress") return withdraw(db, history, lesson, kind);
    if (kind === "approve" || kind === "reject") {
      if (lesson !== pending) throw new Error("Select a pending lesson.");
      if (kind === "reject") return changeStatus(db, lesson, "rejected");
      requireCurrent(workspace, lesson);
      if (active) changeStatus(db, active, "superseded");
      return changeStatus(db, lesson, "approved");
    }
    if (kind === "expire" && lesson === active) {
      discardMigrationBackups(db);
      return changeStatus(db, lesson, "expired");
    }
    if (pending && lesson !== pending) throw new Error("Review the pending replacement first.");
    if (kind === "edit" && (lesson === pending || lesson === active)) {
      requireCurrent(workspace, lesson);
      const text = validateLesson(decision.text);
      if (duplicate(db, text, null)) throw new Error("Lesson already exists.");
      changeStatus(db, lesson, lesson === pending ? "rejected" : "superseded");
      return append(db, { ...lesson, text }, lesson === pending ? "pending" : "approved", null);
    }
    if (lesson !== active) throw new Error("Select an approved lesson.");
    if (kind === "rollback") {
      const prior = history.find(
        (entry) => entry.revision === decision.revision && entry.status === "superseded",
      );
      if (!prior) throw new Error("Select an earlier approved revision.");
      requireCurrent(workspace, prior);
      if (duplicate(db, prior.text, prior.id)) throw new Error("Lesson already exists.");
      changeStatus(db, lesson, "superseded");
      return append(db, prior, "approved", null);
    }
    if (kind === "expand") {
      requireCurrent(workspace, lesson);
      if (lesson.projectId) throw new Error("This lesson already has project scope.");
      changeStatus(db, lesson, "superseded");
      return append(db, lesson, "approved", decision.projectId);
    }
    throw new Error("Invalid lesson decision.");
  });
}
