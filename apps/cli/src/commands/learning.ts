import type { Database } from "bun:sqlite";
import { assessmentStats, reviewStats, runReview } from "@repo/learning";
import { requireScope } from "@repo/session";

export function settings(db: Database) {
  requireScope(db, "project");
  const value = db
    .query<{ enabled: number; recall: number }, []>(
      "SELECT enabled,recall FROM learning_settings WHERE id=1",
    )
    .get();
  if (!value) throw new Error("Learning settings unavailable.");
  return { enabled: value.enabled === 1, recall: value.recall === 1 };
}

export function learningStatus(db: Database) {
  const mode = settings(db);
  const stats = reviewStats(db);
  const assessments = assessmentStats(db);
  return [
    `Learning · ${mode.enabled ? "on" : "paused"} · automatic reviews run locally`,
    `Recall · ${mode.recall ? "on" : "off"} · approved lessons only with --context`,
    `Reviews · ${stats.queued} queued · ${stats.running} running · ${stats.proposed} proposed · ${stats.skipped} skipped · ${stats.failed} failed`,
    `Review cost · $${stats.costUsd.toFixed(stats.costUsd ? 6 : 2)} reported · model requests ${assessments?.calls ?? 0} · unknown costs ${assessments?.unknown ?? 0}`,
    "/learning on · /learning pause · /learning run · /memory review",
    "/learning review <id>@<revision> via local|direct|managed sends evidence once to the selected provider.",
  ].join("\n");
}

export function changeLearning(db: Database, command: string) {
  if (command === "/learning run") {
    if (!settings(db).enabled)
      throw new Error("Learning paused. Enable local reviews with /learning on.");
    return `Local review · ${runReview(db)}`;
  }
  if (command === "/learning on" || command === "/learning pause") {
    const enabled = command === "/learning on";
    db.run("UPDATE learning_settings SET enabled=? WHERE id=1", [Number(enabled)]);
    return enabled
      ? "Learning enabled. Verified fixes may propose a local lesson. Review with /memory review."
      : "Learning paused. Use /memory off to also stop recall.";
  }
  if (command === "/memory on" || command === "/memory off") {
    const recall = command === "/memory on";
    db.run("UPDATE learning_settings SET recall=? WHERE id=1", [Number(recall)]);
    return recall
      ? "Memory recall enabled for approved lessons with --context."
      : "Memory recall off. Approved lessons remain stored locally.";
  }
  throw new Error("Use /learning, /learning on, /learning pause or /learning run.");
}
