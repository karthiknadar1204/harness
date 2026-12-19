import type { Database } from "bun:sqlite";

export function immediate<T>(db: Database, work: () => T): T {
  if (db.inTransaction) return db.transaction(work)();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
