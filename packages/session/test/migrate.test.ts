import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import { bundledCatalogue } from "@repo/models/catalogue";
import {
  conversationHistory,
  journalVersion,
  openJournal,
  prepareDeletion,
  readCommandState,
  startAttempt,
  startStep,
  submitTurn,
  unfinishedOperations,
} from "../src/index.ts";
import { reserveStep } from "../src/operations.ts";

const scope = {
  kind: "project",
  profile: "work",
  account: null,
  worktreeId: "e".repeat(64),
} as const;
const digest = fingerprint(scope);
const models = {
  scope,
  catalogue: bundledCatalogue(),
  profile: null,
  account: null,
  allowedModels: null,
};

function legacy() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-upgrade-")));
  const root = join(home, "shop");
  const stateDir = join(home, "state");
  const folder = join(stateDir, "journals");
  mkdirSync(root);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, `${digest}.sqlite`);
  writeFileSync(path, "", { mode: 0o600 });
  const db = new Database(path, { strict: true });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA wal_autocheckpoint=0;");
  for (let n = 1; n <= 13; n++) {
    const file = `${String(n).padStart(4, "0")}.sql`;
    db.exec(readFileSync(join(import.meta.dir, "../migrations", file), "utf8"));
  }
  db.run("INSERT INTO journal_scope VALUES (1, ?, 'project')", [digest]);
  db.exec("PRAGMA user_version=13; PRAGMA wal_checkpoint(TRUNCATE)");
  const state = readCommandState(db);
  return {
    path,
    db,
    state,
    options: { root, stateDir, scope },
    backup: `${path}.v13.backup`,
    [Symbol.dispose]() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function inspect(path: string) {
  using copy = new Database(path, { readonly: true });
  expect(copy.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
  expect(copy.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(copy.query("SELECT digest FROM journal_scope").get()).toEqual({ digest });
  expect(copy.query("SELECT name FROM sqlite_schema WHERE name='action_runs'").get()).toBeNull();
  return copy.query("SELECT id FROM conversations").all();
}

test("the migration snapshot includes WAL history and in-flight model calls without replaying them", async () => {
  using p = legacy();
  const { conversationId } = p.state;
  const intent = {
    prompt: "Review the receipt.",
    mode: "ask",
    conversationId,
    taskId: null,
  } as const;
  const request = { key: operationKeySchema.parse("receipt"), intent };
  const turn = submitTurn(p.db, models, request);
  if (turn.kind !== "created") throw new Error(turn.kind);
  const parent = startAttempt(p.db, turn.receipt.id, 60000);
  if (!parent) throw new Error("Missing parent");
  const call = reserveStep(p.db, parent, {
    kind: "model-call",
    position: 1,
    intent: { modelId: "local/receipt" },
  });
  if (call.kind !== "created" || !startStep(p.db, parent, call.receipt.id, 60000))
    throw new Error("Missing call");
  p.db.run("UPDATE operations SET lease_until=0 WHERE status='running'");
  expect(statSync(`${p.path}-wal`).size).toBeGreaterThan(0);
  using upgraded = await openJournal(p.options);
  expect(statSync(p.backup).mode & 0o777).toBe(0o600);
  expect(inspect(p.backup)).toEqual([{ id: conversationId }]);
  using snapshot = new Database(p.backup, { readonly: true });
  expect(snapshot.query("SELECT status FROM operations WHERE id=?").get(call.receipt.id)).toEqual({
    status: "running",
  });
  expect(conversationHistory(upgraded, conversationId)).toMatchObject([
    { text: intent.prompt, outcome: "uncertain" },
  ]);
  expect(unfinishedOperations(upgraded, conversationId)).toContainEqual({
    id: call.receipt.id,
    kind: "model-call",
    attempt: 1,
    status: "uncertain",
  });
  expect(submitTurn(upgraded, models, request)).toMatchObject({
    kind: "replay",
    receipt: { id: parent.id, status: "uncertain" },
  });
  expect(startAttempt(upgraded, parent.id, 60000)).toBeNull();
  expect(upgraded.query("SELECT count(*) AS total FROM operations").get()).toEqual({ total: 2 });
  const before = statSync(p.backup).ino;
  using again = await openJournal(p.options);
  expect(again.query("PRAGMA user_version").get()).toEqual({ user_version: journalVersion });
  expect(statSync(p.backup).ino).toBe(before);
});

test("an interrupted upgrade leaves the old schema usable, and simultaneous restarts migrate once", async () => {
  using p = legacy();
  const child = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `
    import {Database} from "bun:sqlite";
    import {migrate} from "./src/migrate.ts";
    const db=new Database(${JSON.stringify(p.path)});
    db.exec("BEGIN IMMEDIATE");
    migrate(db,"${digest}","project");
    db.exec("INSERT INTO conversations VALUES ('interrupted', 0)");
    process.exit(42);
  `,
    ],
    { cwd: join(import.meta.dir, ".."), timeout: 10000 },
  );
  expect(child.stderr.toString()).toBe("");
  expect(child.exitCode).toBe(42);
  expect(inspect(p.path)).toEqual([{ id: p.state.conversationId }]);
  expect(inspect(p.backup)).toEqual([{ id: p.state.conversationId }]);
  const open = async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      import {openJournal} from "./src/db.ts";
      using db=await openJournal(${JSON.stringify(p.options)});
      console.log(db.query("PRAGMA user_version").get().user_version);
    `,
      ],
      { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", timeout: 10000 },
    );
    expect(await child.stderr.text()).toEqual("");
    expect(await child.exited).toBe(0);
    return Number(await child.stdout.text());
  };
  expect(await Promise.all([open(), open()])).toEqual([journalVersion, journalVersion]);
  using migrated = await openJournal(p.options);
  prepareDeletion(migrated, p.state, p.state.conversationId).respond();
  expect(existsSync(p.backup)).toBeFalse();
}, 15000);

test("a migration SQL error rolls back earlier DDL and retains the verified old snapshot", async () => {
  using p = legacy();
  p.db.exec("CREATE TABLE hook_grants (n INTEGER)");
  await expect(openJournal(p.options)).rejects.toThrow("already exists");
  expect(inspect(p.path)).toEqual(inspect(p.backup));
  p.db.exec("DROP TABLE hook_grants");
  using retry = await openJournal(p.options);
  expect(readCommandState(retry)).toEqual(p.state);
});

test("unsafe backup destinations, corrupt foreign keys and unversioned schemas block an upgrade", async () => {
  using p = legacy();
  symlinkSync(p.path, p.backup);
  await expect(openJournal(p.options)).rejects.toThrow("Unsafe journal backup");
  expect(inspect(p.path)).toEqual([{ id: p.state.conversationId }]);
  rmSync(p.backup);
  p.db.exec("PRAGMA foreign_keys=OFF; INSERT INTO turns VALUES('turn','missing','task',1)");
  await expect(openJournal(p.options)).rejects.toThrow("integrity");
  p.db.exec("DELETE FROM turns; PRAGMA user_version=0");
  await expect(openJournal(p.options)).rejects.toThrow("existing data");
  expect(existsSync(p.backup)).toBeFalse();
});

test("losing a migrated journal never creates a new history over a previous snapshot", async () => {
  using p = legacy();
  const upgraded = await openJournal(p.options);
  upgraded.close();
  p.db.close();
  rmSync(p.path);
  await expect(openJournal(p.options)).rejects.toThrow("migration backups");
  expect(existsSync(p.path)).toBeFalse();
  expect(inspect(p.backup)).toEqual([{ id: p.state.conversationId }]);
});

test("a structurally incomplete database cannot be promoted or reused as the current version", async () => {
  using p = legacy();
  p.db.exec("DROP TABLE memory_revisions");
  await expect(openJournal(p.options)).rejects.toThrow("Incompatible journal schema");
  expect(inspect(p.path)).toEqual(inspect(p.backup));
  p.db.exec(`PRAGMA user_version=${journalVersion}`);
  await expect(openJournal(p.options)).rejects.toThrow("Incompatible journal schema");
});

test("current journals reject modified constraints even with every expected table present", async () => {
  using p = legacy();
  const upgraded = await openJournal(p.options);
  const row = upgraded
    .query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name='hook_grants'")
    .get();
  if (!row) throw new Error("Missing hook grants.");
  upgraded.exec("DROP TABLE hook_grants");
  upgraded.exec(row.sql.replace("before-commit", "before- commit"));
  upgraded.close();
  await expect(openJournal(p.options)).rejects.toThrow("Incompatible journal schema");
  expect(inspect(p.backup)).toEqual([{ id: p.state.conversationId }]);
});
