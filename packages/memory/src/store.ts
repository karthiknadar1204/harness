import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { type LessonEvidence, lessonEvidenceSchema } from "@repo/contracts/learning";
import { fingerprint } from "@repo/contracts/operations";
import { immediate, requireScope } from "@repo/session";
import { z } from "zod";
import { validateEvidence, validateLesson } from "./validate.ts";

const digest = z.string().regex(/^[\da-f]{64}$/);
const lessonSchema = z.strictObject({
  id: z.uuid(),
  topic: digest,
  revision: z.int().positive(),
  jobId: z.uuid(),
  conversationId: z.uuid(),
  status: z.enum([
    "pending",
    "approved",
    "superseded",
    "rejected",
    "suppressed",
    "expired",
    "stale",
  ]),
  text: z.string(),
  evidence: lessonEvidenceSchema,
  projectId: digest.nullable(),
  createdAt: z.int().nonnegative(),
});

export type Lesson = z.infer<typeof lessonSchema>;
type Input = {
  jobId: string;
  conversationId: string;
  evidence: LessonEvidence;
  text: string;
  topic: string;
};
type Row = Omit<Lesson, "evidence"> & { evidence: string; digest: string };
const select = `
  SELECT r.id,t.topic,r.revision,r.job_id AS jobId,r.conversation_id AS conversationId,
    r.status,r.text,r.evidence,r.project_id AS projectId,r.created_at AS createdAt,r.digest
  FROM memory_revisions r JOIN memory_topics t ON t.id=r.id`;

function parse({ evidence, digest, ...fields }: Row) {
  const lesson = lessonSchema.parse({ ...fields, evidence: JSON.parse(evidence) });
  if (fingerprint(lesson) !== digest) throw new Error("Saved lesson changed.");
  validateLesson(lesson.text);
  validateEvidence(lesson.evidence);
  return lesson;
}

export function lessons(db: Database): Lesson[] {
  requireScope(db, "project");
  return db
    .query<Row, []>(`${select}
      WHERE r.status IN ('pending','approved') OR
        (r.revision=(SELECT revision FROM memory_revisions WHERE id=r.id
          ORDER BY status='suppressed' DESC, revision DESC LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM memory_revisions WHERE id=r.id AND status IN ('pending','approved')))
      ORDER BY r.created_at DESC,r.revision DESC,r.id
    `)
    .all()
    .map(parse);
}

export function revisions(db: Database, id: string): Lesson[] {
  requireScope(db, "project");
  return db
    .query<Row, [string]>(`${select} WHERE r.id=? ORDER BY r.revision DESC`)
    .all(id)
    .map(parse);
}

export function approved(db: Database, projectId: string | null): Lesson[] {
  requireScope(db, "project");
  return db
    .query<Row, [string | null]>(
      `${select} WHERE r.status='approved' AND (?1 IS NULL OR r.project_id=?1)`,
    )
    .all(projectId)
    .map(parse);
}

export function changeStatus(db: Database, lesson: Lesson, status: Lesson["status"]) {
  const updated = { ...lesson, status };
  const result = db.run(
    "UPDATE memory_revisions SET status=?,digest=? WHERE id=? AND revision=? AND digest=?",
    [status, fingerprint(updated), lesson.id, lesson.revision, fingerprint(lesson)],
  );
  if (result.changes !== 1) throw new Error("Lesson changed. Review it again.");
  return updated;
}

export function append(
  db: Database,
  from: Input,
  status: "pending" | "approved",
  projectId: string | null,
) {
  const row = db
    .query<{ id: string; revision: number }, [string, string]>(`
    INSERT INTO memory_topics(id,topic,revision) VALUES(?,?,1)
    ON CONFLICT(topic) DO UPDATE SET revision=revision+1
    RETURNING id,revision
  `)
    .get(randomUUID(), from.topic);
  if (!row) throw new Error("Missing lesson topic.");
  const lesson = lessonSchema.parse({
    ...row,
    jobId: from.jobId,
    conversationId: from.conversationId,
    topic: from.topic,
    evidence: from.evidence,
    text: validateLesson(from.text),
    status,
    projectId,
    createdAt: Date.now(),
  });
  validateEvidence(lesson.evidence);
  db.run(
    `INSERT INTO memory_revisions(id,revision,conversation_id,job_id,status,text,evidence,project_id,created_at,digest)
    VALUES(?,?,?,?,?,?,?,?,?,?)`,
    [
      lesson.id,
      lesson.revision,
      lesson.conversationId,
      lesson.jobId,
      status,
      lesson.text,
      JSON.stringify(lesson.evidence),
      projectId,
      lesson.createdAt,
      fingerprint(lesson),
    ],
  );
  return lesson;
}

export function duplicate(db: Database, text: string, exceptId: string | null) {
  const normalized = (line: string) =>
    line.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
  const target = normalized(text);
  return db
    .query<{ text: string }, [string | null]>(`
    SELECT text FROM memory_revisions
    WHERE id IS NOT ? AND status IN ('approved','pending','suppressed')
  `)
    .all(exceptId)
    .some((row) => normalized(row.text) === target);
}

export function propose(db: Database, input: Input): Lesson | null {
  return immediate(db, () => {
    requireScope(db, "project");
    const text = validateLesson(input.text);
    const seen = db
      .query(`
      SELECT 1 FROM memory_revisions r JOIN memory_topics t ON t.id=r.id
      WHERE r.job_id=? OR (t.topic=? AND r.status IN ('pending','suppressed'))
    `)
      .get(input.jobId, input.topic);
    if (seen || duplicate(db, text, null)) return null;
    return append(db, input, "pending", null);
  });
}
