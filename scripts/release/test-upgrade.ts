import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { version } from "../../apps/cli/package.json";

const [previous, current, extra] = process.argv.slice(2);
if (!previous || !current || extra !== undefined || !isAbsolute(previous) || !isAbsolute(current))
  throw new Error("Use test-upgrade.ts /absolute/previous /absolute/current.");

const home = realpathSync(mkdtempSync(join(tmpdir(), "harness upgrade ")));
const project = join(home, "project");
const state = join(home, "state");
const journals = join("harness", "journals");
const trust = ["--trust-root", project];
const status = ["exec", ...trust, "--json", "--request-id", "before", "/status"];
const prompt = "Review the receipt total.";

function installation(binary: string, stateHome: string) {
  const options = {
    cwd: project,
    env: { HOME: home, XDG_STATE_HOME: stateHome, HARNESS_URL: "invalid", PATH: "/usr/bin:/bin" },
    timeout: 15000,
  };
  function run(args: string[], input: string, code: number) {
    const child = Bun.spawnSync([binary, ...args], { ...options, stdin: Buffer.from(input) });
    const errors = child.stderr.toString();
    assert.equal(child.exitCode, code, `${binary} ${args[0]} exited ${child.exitCode} ${errors}`);
    if (!code) assert.equal(errors, "");
    return errors || child.stdout.toString();
  }
  return {
    run,
    history: () => run(["exec", ...trust, "/history"], "", 0),
    replay: () => run(status, "", 0),
    queue: () => JSON.parse(run(["queue", ...trust, "--request-id", "pending"], prompt, 0)),
    start: () => Bun.spawn([binary, ...status], { ...options, stdin: "ignore", stderr: "pipe" }),
  };
}

function snapshot(path: string, schema: number) {
  assert.equal(statSync(path).mode & 0o077, 0);
  using db = new Database(path, { readonly: true });
  assert.deepEqual(db.query("PRAGMA user_version").get(), { user_version: schema });
  assert.deepEqual(db.query("PRAGMA integrity_check").get(), { integrity_check: "ok" });
  assert.equal(db.query("PRAGMA foreign_key_check").get(), null);
  return {
    commands: db.query("SELECT * FROM command_runs ORDER BY id").all(),
    operations: db.query("SELECT * FROM operations ORDER BY id").all(),
    conversations: db.query("SELECT * FROM conversation_states ORDER BY conversation_id").all(),
  };
}

function opened(pid: number, path: string) {
  if (process.platform === "darwin")
    return Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-t", "-a", "-p", String(pid), path], {
      timeout: 2000,
    }).success;
  const files = `/proc/${pid}/fd`;
  const journal = statSync(path);
  return readdirSync(files).some((fd) => {
    const info = statSync(join(files, fd), { throwIfNoEntry: false });
    return info?.dev === journal.dev && info.ino === journal.ino;
  });
}

async function interrupt(path: string, cli: ReturnType<typeof installation>) {
  using writer = new Database(path, { readwrite: true });
  writer.exec("BEGIN IMMEDIATE");
  const child = cli.start();
  try {
    const deadline = performance.now() + 10000;
    while (!opened(child.pid, path)) {
      assert(
        child.exitCode === null && performance.now() < deadline,
        "Upgrader did not open the journal.",
      );
      await Bun.sleep(20);
    }
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    writer.exec("ROLLBACK");
  }
  assert.equal(child.signalCode, "SIGKILL");
}

try {
  mkdirSync(project);
  const old = installation(previous, state);
  const next = installation(current, state);
  assert.equal(old.run(["--version"], "", 0), "harness 0.1.0\n");
  const doctor = JSON.parse(next.run(["doctor", "--json"], "", 0));
  assert.equal(doctor.version, version);
  assert(doctor.journalVersion > 13);
  old.run(["exec", ...trust, "/mode plan"], "", 0);
  const saved = old.replay();
  const request = ["exec", ...trust, "--json", "--request-id", "receipt", prompt];
  const offline = old.run(request, "", 3);
  const history = old.history();
  assert(history.includes(prompt));
  const pending = old.queue();
  assert(pending.operationId && pending.status === "claimed" && !pending.replayed);

  const directory = join(state, journals);
  const files = readdirSync(directory).filter((file) => file.endsWith(".sqlite"));
  assert(files.length === 1 && files[0]);
  const path = join(directory, files[0]);
  const before = snapshot(path, 13);
  assert.equal(before.commands.length, 3);
  assert.equal(before.operations.length, 1);
  await interrupt(path, next);
  assert.deepEqual(snapshot(path, 13), before);
  assert.equal(old.history(), history);

  assert.equal(next.replay(), saved);
  assert.equal(next.history(), history);
  assert.equal(next.run(request, "", 3), offline);
  assert.deepEqual(next.queue(), { ...pending, replayed: true });
  assert.match(
    next.run(["queue", ...trust, "--request-id", "pending"], "Changed input", 1),
    /conflict/i,
  );
  assert.deepEqual(snapshot(path, doctor.journalVersion), before);
  assert.match(old.run(status, "", 1), /Unsupported journal version/);
  assert.deepEqual(snapshot(path, doctor.journalVersion), before);

  const backup = `${path}.v13.backup`;
  assert.deepEqual(snapshot(backup, 13), before);
  const restored = join(home, "restored");
  mkdirSync(join(restored, journals), { recursive: true, mode: 0o700 });
  copyFileSync(backup, join(restored, journals, basename(path)));
  const recovery = installation(previous, restored);
  assert.equal(recovery.history(), history);
  assert.equal(recovery.replay(), saved);
  assert.deepEqual(recovery.queue(), { ...pending, replayed: true });
  console.log(
    `Harness 0.1.0 to ${version} passed interruption, migration, replay, downgrade refusal and backup recovery.`,
  );
} finally {
  rmSync(home, { recursive: true, force: true });
}
