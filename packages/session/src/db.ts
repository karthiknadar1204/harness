import { Database, SQLiteError } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fingerprint, type JournalScope, journalScopeSchema } from "@repo/contracts/operations";
import { outsideWorkspace } from "@repo/workspace";
import { migrationBackups } from "./backup.ts";
import { journalVersion, migrate, readVersion } from "./migrate.ts";
import { markExpired } from "./recover.ts";
import { immediate } from "./transaction.ts";

type JournalOptions = { stateDir: string; root: string; scope: JournalScope };
export type AccountScope = Extract<JournalScope, { kind: "account" }>;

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

async function journalFile(stateDir: string, root: string | null, digest: string) {
  if (!isAbsolute(stateDir)) throw new Error("The state directory must be absolute.");
  const directory = join(stateDir, "journals");
  const resolved = root === null ? directory : await outsideWorkspace(root, directory);
  if (!resolved) throw new Error("The journal must be outside the workspace.");
  if (root === null) {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const state = await lstat(stateDir);
    if (!state.isDirectory() || state.uid !== process.getuid?.() || (state.mode & 0o022) !== 0) {
      throw new Error(
        "The account state directory must be owned and writable only by the current user.",
      );
    }
  }
  await mkdir(resolved, { recursive: true, mode: 0o700 });
  const folder = await lstat(directory);
  if (!folder.isDirectory() || folder.uid !== process.getuid?.() || (folder.mode & 0o077) !== 0) {
    throw new Error("The journal directory must be private and owned by the current user.");
  }

  const path = join(await realpath(resolved), `${digest}.sqlite`);
  if (!lstatSync(path, { throwIfNoEntry: false }) && migrationBackups(path).length)
    throw new Error(
      "Missing journal with existing migration backups. Keep the backups for recovery.",
    );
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
      readVersion(db);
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

export function requireScope(db: Database, kind: "project" | "account") {
  if (!db.query("SELECT 1 FROM journal_scope WHERE kind = ?").get(kind)) {
    throw new Error(`This operation requires a ${kind} journal.`);
  }
}

export function openJournal({ stateDir, root, scope }: JournalOptions) {
  return openScopedJournal(stateDir, root, scope);
}

export type ProjectScope = Extract<JournalScope, { kind: "project" }>;

export function readLinkedJournal<T>(
  db: Database,
  scope: ProjectScope,
  worktreeId: string,
  read: (source: Database) => T,
): T | null {
  requireScope(db, "project");
  const matches = (source: Database, digest: string) =>
    source
      .query("SELECT 1 FROM journal_scope WHERE id=1 AND kind='project' AND digest=?")
      .get(digest);
  if (!matches(db, fingerprint(scope))) throw new Error("Project journal changed.");
  const digest = fingerprint({ ...scope, worktreeId });
  const file = join(dirname(db.filename), `${digest}.sqlite`);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const info = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (!info && suffix) continue;
    if (
      !info?.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0
    )
      return null;
  }
  using source = new Database(file, { readonly: true, strict: true });
  source.exec("PRAGMA query_only=ON; BEGIN");
  if (readVersion(source) !== journalVersion || !matches(source, digest)) return null;
  return read(source);
}

export function openAccountJournal({ stateDir, scope }: { stateDir: string; scope: AccountScope }) {
  return openScopedJournal(stateDir, null, scope);
}

async function openScopedJournal(stateDir: string, root: string | null, scope: JournalScope) {
  const parsed = journalScopeSchema.parse(scope);
  if (root === null && parsed.kind !== "account") throw new Error("An account scope is required.");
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
