import { Database, SQLiteError } from "bun:sqlite";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fingerprint, type JournalScope, journalScopeSchema } from "@repo/contracts/operations";
import { outsideWorkspace } from "@repo/workspace";
import initial from "../migrations/0001.sql" with { type: "text" };
import modelEvents from "../migrations/0002.sql" with { type: "text" };
import { markExpired } from "./recover.ts";
import { immediate } from "./transaction.ts";

type JournalOptions = { stateDir: string; root: string; scope: JournalScope };

const busyTimeoutMs = 5000;

async function privateFile(path: string) {
  const file = await lstat(path);
  return (
    file.isFile() &&
    file.nlink === 1 &&
    file.uid === process.getuid?.() &&
    (file.mode & 0o077) === 0
  );
}

async function checkFile(path: string) {
  if (!(await privateFile(path))) {
    throw new Error("The journal must be a private file owned by the current user.");
  }
}

async function journalFile(stateDir: string, root: string, digest: string) {
  if (!isAbsolute(stateDir)) throw new Error("The state directory must be absolute.");
  const directory = join(stateDir, "journals");
  const resolved = await outsideWorkspace(root, directory);
  if (!resolved) throw new Error("The journal must be outside the workspace.");
  await mkdir(resolved, { recursive: true, mode: 0o700 });
  const folder = await lstat(directory);
  if (!folder.isDirectory() || folder.uid !== process.getuid?.() || (folder.mode & 0o077) !== 0) {
    throw new Error("The journal directory must be private and owned by the current user.");
  }

  const path = join(resolved, `${digest}.sqlite`);
  try {
    await writeFile(path, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    await checkFile(path);
  }
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    try {
      const sidecar = path + suffix;
      if (!(await privateFile(sidecar))) {
        await Bun.sleep(10);
        await checkFile(sidecar);
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  return path;
}

async function connect(path: string) {
  const deadline = performance.now() + busyTimeoutMs;
  while (true) {
    const db = new Database(path, { strict: true, readwrite: true, create: false });
    try {
      db.exec("PRAGMA busy_timeout = 0");
      const row = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").all()[0];
      if (row?.journal_mode !== "wal") throw new Error("SQLite WAL is unavailable.");
      return db;
    } catch (error) {
      db.close();
      if (
        !(error instanceof SQLiteError && error.code?.startsWith("SQLITE_BUSY")) ||
        performance.now() >= deadline
      ) {
        throw error;
      }
      await Bun.sleep(25);
    }
  }
}

function migrate(db: Database, digest: string, kind: JournalScope["kind"]) {
  using versionQuery = db.prepare<{ user_version: number }, []>("PRAGMA user_version");
  const version = versionQuery.get()?.user_version;
  if (version === 0) {
    db.exec(initial);
    db.run("INSERT INTO journal_scope (id, digest, kind) VALUES (1, ?, ?)", [digest, kind]);
  } else if (version !== 1 && version !== 2) {
    throw new Error("Unsupported journal version. Check your Harness installation.");
  }
  const row = db
    .query<{ digest: string }, [string]>(
      "SELECT digest FROM journal_scope WHERE id = 1 AND kind = ?",
    )
    .get(kind);
  if (row?.digest !== digest)
    throw new Error("Journal scope does not match the selected account or workspace.");
  if (version < 2) {
    db.exec(modelEvents);
    db.exec("PRAGMA user_version = 2");
  }
}

export async function openJournal({ stateDir, root, scope }: JournalOptions): Promise<Database> {
  const parsed = journalScopeSchema.parse(scope);
  const digest = fingerprint(parsed);
  const path = await journalFile(stateDir, root, digest);
  const db = await connect(path);
  try {
    db.exec(
      `PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL`,
    );
    immediate(db, () => {
      migrate(db, digest, parsed.kind);
      markExpired(db);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
