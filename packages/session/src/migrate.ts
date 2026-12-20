import { Database } from "bun:sqlite";
import { fingerprint, type JournalScope } from "@repo/contracts/operations";
import initial from "../migrations/0001.sql" with { type: "text" };
import modelEvents from "../migrations/0002.sql" with { type: "text" };
import commands from "../migrations/0003.sql" with { type: "text" };
import decisions from "../migrations/0004.sql" with { type: "text" };
import generations from "../migrations/0005.sql" with { type: "text" };
import context from "../migrations/0006.sql" with { type: "text" };
import edits from "../migrations/0007.sql" with { type: "text" };
import recovery from "../migrations/0008.sql" with { type: "text" };
import artifacts from "../migrations/0009.sql" with { type: "text" };
import history from "../migrations/0010.sql" with { type: "text" };
import summaries from "../migrations/0011.sql" with { type: "text" };
import learning from "../migrations/0012.sql" with { type: "text" };
import assessment from "../migrations/0013.sql" with { type: "text" };
import actions from "../migrations/0014.sql" with { type: "text" };
import sharing from "../migrations/0015.sql" with { type: "text" };
import { backUpJournal, migrationBackups } from "./backup.ts";

const migrations = [
  initial,
  modelEvents,
  commands,
  decisions,
  generations,
  context,
  edits,
  recovery,
  artifacts,
  history,
  summaries,
  learning,
  assessment,
  actions,
  sharing,
];

export const journalVersion = migrations.length;

let expectedSchema: string | undefined;

function schemaDigest(db: Database) {
  using layout = db.prepare(
    `SELECT type,name,tbl_name,sql FROM sqlite_schema
     WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY type,name`,
  );
  return fingerprint(layout.values());
}

function checkSchema(db: Database) {
  if (expectedSchema === undefined) {
    using reference = new Database(":memory:");
    reference.exec(migrations.join("\n"));
    expectedSchema = schemaDigest(reference);
  }
  if (schemaDigest(db) !== expectedSchema)
    throw new Error("Incompatible journal schema. Keep the original journal and its backup.");
}

export function readVersion(db: Database) {
  using query = db.prepare<{ user_version: number }, []>("PRAGMA user_version");
  const version = query.get()?.user_version;
  if (version === undefined || version < 0 || version > journalVersion)
    throw new Error("Unsupported journal version. Check your Harness installation.");
  return version;
}

function checkScope(db: Database, digest: string, kind: JournalScope["kind"]) {
  using query = db.prepare<{ digest: string }, [string]>(
    "SELECT digest FROM journal_scope WHERE id = 1 AND kind = ?",
  );
  if (query.get(kind)?.digest !== digest)
    throw new Error("Journal scope does not match the selected account or workspace.");
}

function checkIntegrity(db: Database) {
  using integrity = db.prepare<{ integrity_check: string }, []>("PRAGMA integrity_check(1)");
  using foreignKeys = db.prepare("PRAGMA foreign_key_check");
  if (integrity.get()?.integrity_check !== "ok" || foreignKeys.get())
    throw new Error("Journal integrity check failed. Preserve the journal and its backup.");
}

export function migrate(db: Database, digest: string, kind: JournalScope["kind"]) {
  if (!db.inTransaction) throw new Error("Journal migration requires a transaction.");
  const version = readVersion(db);
  if (version === 0) {
    using existing = db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1");
    if (existing.get() || migrationBackups(db.filename).length)
      throw new Error("Cannot initialize a journal over existing data or migration backups.");
    db.exec(initial);
    db.run("INSERT INTO journal_scope (id, digest, kind) VALUES (1, ?, ?)", [digest, kind]);
  }
  checkScope(db, digest, kind);
  if (version === journalVersion) return checkSchema(db);
  if (version > 0) {
    checkIntegrity(db);
    backUpJournal(db, version, (copy) => {
      if (readVersion(copy) !== version) throw new Error("Unexpected journal backup version.");
      checkScope(copy, digest, kind);
      checkIntegrity(copy);
    });
  }
  for (const sql of migrations.slice(Math.max(version, 1))) db.exec(sql);
  db.exec(`PRAGMA user_version = ${journalVersion}`);
  checkSchema(db);
  checkIntegrity(db);
}
