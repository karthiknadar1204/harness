import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { commandEventsSchema } from "@repo/contracts/events";
import { executable } from "./fixture.ts";

const driver = join(import.meta.dir, "pty-driver.py");
type Action =
  | { send: string }
  | { expect: string }
  | { columns: number }
  | { signal: "SIGTERM" | "SIGHUP" | "SIGKILL" }
  | { write: { path: string; text: string } }
  | { exec: string };
export const exit = [{ send: "/exit\r" }, { expect: "Goodbye." }];

export function terminalFixture() {
  return installedTerminal(executable);
}

export function installedTerminal(binary: string) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness terminal ")));
  const repo = join(home, "shop");
  const nested = join(repo, "apps", "store");
  const config = join(home, ".config", "harness");
  const state = join(home, ".local", "state", "harness");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TERM: "xterm-256color",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    HARNESS_URL: "http://127.0.0.1:1",
  };
  mkdirSync(nested, { recursive: true });
  mkdirSync(config, { recursive: true });
  const init = Bun.spawnSync(["git", "init", "-b", "feature/cart", repo], { env });
  if (!init.success) throw new Error(init.stderr.toString());

  function launch(cwd: string, args: string[], actions: Action[] | null) {
    const command = actions === null ? [binary] : ["python3", "-I", "-X", "utf8", driver, binary];
    const result = Bun.spawnSync([...command, ...args], {
      cwd,
      env,
      stdin: actions === null ? "ignore" : Buffer.from(JSON.stringify(actions)),
      timeout: 5000,
    });
    if (actions && result.stderr.length)
      throw new Error(`${result.stderr}\n${result.stdout.toString().slice(-1700)}`);
    return {
      code: result.exitCode,
      text: result.stdout.toString() + result.stderr.toString(),
    };
  }

  function interactive(cwd: string, args: string[], actions: Action[]) {
    return launch(cwd, args, [
      { expect: "Trust this directory" },
      { send: "yes\r" },
      { expect: "/help" },
      ...actions,
    ]);
  }

  function commands() {
    const folder = join(state, "journals");
    const files = readdirSync(folder).filter((name) => name.endsWith(".sqlite"));
    const [file] = files;
    if (!file || files.length !== 1) throw new Error("Expected one project journal.");
    using db = new Database(join(folder, file), { readonly: true });
    return db
      .query<{ input: string; conversation_id: string; events: string }, []>(
        "SELECT input,conversation_id,events FROM command_runs ORDER BY id",
      )
      .all()
      .map((row) => ({ ...row, events: commandEventsSchema.parse(JSON.parse(row.events)) }));
  }
  return {
    home,
    repo,
    nested,
    config,
    state,
    launch,
    interactive,
    commands,
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}
