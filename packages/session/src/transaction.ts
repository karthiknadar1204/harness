import type { Database } from "bun:sqlite";

function transaction<T>(db: Database, begin: "BEGIN" | "BEGIN IMMEDIATE", work: () => T): T {
  db.exec(begin);
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function immediate<T>(db: Database, work: () => T): T {
  if (!db.inTransaction) return transaction(db, "BEGIN IMMEDIATE", work);
  db.exec("SAVEPOINT nested_write");
  try {
    const result = work();
    db.exec("RELEASE nested_write");
    return result;
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK TO nested_write; RELEASE nested_write");
    throw error;
  }
}

export function readTransaction<T>(db: Database, work: () => T): T {
  return db.inTransaction ? work() : transaction(db, "BEGIN", work);
}
