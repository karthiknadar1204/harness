import { Database } from "bun:sqlite";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

function sync(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function ownedFile(path: string, mask: number) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return false;
  if (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() || file.mode & mask)
    throw new Error("Unsafe journal backup. Check file ownership and permissions.");
  return true;
}

export function migrationBackups(path: string) {
  const prefix = basename(path);
  const root = dirname(path);
  return readdirSync(root)
    .filter((name) => name.startsWith(prefix) && /^\.v\d+\.backup$/.test(name.slice(prefix.length)))
    .map((name) => join(root, name));
}

function existingBackup(db: Database, path: string) {
  for (const suffix of ["-shm", "-wal", "-journal"]) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false }))
      throw new Error("Unexpected SQLite sidecar for journal backup.");
  }
  if (!ownedFile(path, 0o077)) return false;
  using copy = new Database(path, { readonly: true });
  using version = copy.prepare<{ user_version: number }, []>("PRAGMA user_version");
  using scope = copy.prepare<{ digest: string }, []>("SELECT digest FROM journal_scope WHERE id=1");
  if (
    path !== `${db.filename}.v${version.get()?.user_version}.backup` ||
    basename(db.filename) !== `${scope.get()?.digest}.sqlite`
  )
    throw new Error("Journal backup belongs to a different version or workspace.");
  return true;
}

export function discardMigrationBackups(db: Database) {
  if (!db.inTransaction) throw new Error("Removing journal backups requires a transaction.");
  const backups = migrationBackups(db.filename).filter((path) => existingBackup(db, path));
  for (const path of backups) unlinkSync(path);
  if (backups.length) sync(dirname(db.filename));
}

export function backUpJournal(db: Database, version: number, verify: (copy: Database) => void) {
  const target = `${db.filename}.v${version}.backup`;
  const staging = `${target}.pending`;
  const temporary = join(staging, "snapshot");
  existingBackup(db, target);
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  const folder = lstatSync(staging);
  if (!folder.isDirectory() || folder.uid !== process.getuid?.() || folder.mode & 0o077)
    throw new Error("Unsafe journal backup directory.");
  if (ownedFile(temporary, 0o022)) unlinkSync(temporary);
  try {
    using reader = new Database(db.filename, { readonly: true });
    reader.run("VACUUM INTO ?", [temporary]);
    chmodSync(temporary, 0o600);
    using copy = new Database(temporary, { readonly: true });
    verify(copy);
    sync(temporary);
    renameSync(temporary, target);
    sync(dirname(target));
  } finally {
    if (ownedFile(temporary, 0o022)) unlinkSync(temporary);
    rmdirSync(staging);
  }
}
