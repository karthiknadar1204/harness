import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandEventsSchema } from "@repo/contracts/events";
import { maxPromptLength } from "@repo/contracts/operations";
import { executable } from "./fixture.ts";

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness exec ")));
  const root = join(home, "shop");
  const alias = join(home, "alias");
  mkdirSync(root);
  symlinkSync(root, alias);
  const trust = ["--trust-root", root];

  function exec(args: string[], input: string | Buffer | null) {
    const { exitCode, stdout, stderr } = Bun.spawnSync([executable, "exec", "-c", root, ...args], {
      cwd: home,
      env: { HOME: home, PATH: process.env.PATH, HARNESS_URL: "invalid" },
      stdin: input === null ? "ignore" : typeof input === "string" ? Buffer.from(input) : input,
      timeout: 5000,
    });
    return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
  }

  return {
    root,
    alias,
    trust,
    exec,
    state: join(home, ".local", "state", "harness"),
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function events({ exitCode, stdout }: { exitCode: number; stdout: string }) {
  expect(stdout.endsWith("\n")).toBe(true);
  const rows = stdout
    .slice(0, -1)
    .split("\n")
    .map((line): unknown => JSON.parse(line));
  const parsed = commandEventsSchema.parse(rows);
  expect(exitCode).toBe(parsed[2].exitCode);
  return parsed;
}

test("piped status emits three ordered events and retries preserve the original status", () => {
  using terminal = fixture();
  const { exec, root, trust } = terminal;
  const options = [...trust, "--json", "--request-id", "status:1"];
  const result = exec([...options, "-"], "/status\r\n");
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  const [start, status, finish] = events(result);
  expect(start).toMatchObject({ requestId: "status:1", command: "status" });
  expect(status).toMatchObject({
    type: "status",
    root,
    mode: "ask",
    connection: "local",
    account: null,
    model: { id: "openai/gpt-5-mini" },
    catalogue: { source: "bundled" },
  });
  expect(finish.outcome).toBe("success");

  expect(exec([...trust, "/mode plan"], null).exitCode).toBe(0);
  expect(exec([...options, "/status"], null)).toEqual(result);
  const conflict = exec([...options, "/new"], null);
  expect(conflict.exitCode).toBe(1);
  expect(events(conflict)[2].outcome).toBe("error");
  const next = exec([...trust, "--json", "/status"], null);
  expect(events(next)[1]).toMatchObject({ type: "status", mode: "plan" });
});

test("plain output and JSON report command errors without echoing private prompts", () => {
  using terminal = fixture();
  const { exec, trust } = terminal;
  const human = exec([...trust, "/status"], "unrelated piped input");
  expect(human.exitCode).toBe(0);
  expect(human.stdout).toContain("Project");
  expect(human.stdout).not.toContain("unrelated piped input");
  expect(human.stderr).toBe("");
  const invalid = exec([...trust, "--json", "/unknown"], null);
  expect(invalid.exitCode).toBe(2);
  expect(events(invalid)[2].outcome).toBe("invalid");
  for (const result of [
    exec([...trust, "--json", "--", "--private-input"], null),
    exec([...trust, "--json", "-"], "private-input\n/exit\n"),
  ]) {
    expect(result.exitCode).toBe(3);
    expect(events(result)[2].outcome).toBe("unavailable");
    expect(result.stdout + result.stderr).not.toContain("private-input");
  }
});

test("exec never prompts on a pipe or registers an untrusted project", () => {
  using terminal = fixture();
  const { root, alias, exec, state } = terminal;
  for (const args of [
    [],
    ["--trust-root", "shop"],
    ["--trust-root", `${root}/`],
    ["--trust-root", alias],
  ]) {
    const result = exec([...args, "--json", "-"], "/status\n");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--trust-root");
    expect(existsSync(state)).toBe(false);
  }
});

test("exec rejects malformed arguments and invalid input before dispatch", () => {
  using terminal = fixture();
  const { exec, trust } = terminal;
  const options = [...trust, "--json"];
  for (const args of [
    [],
    ["/help", "extra"],
    ["--json", "/status"],
    ["--request-id", "bad/key", "/status"],
    ["--request-id", "one", "--request-id", "two", "/status"],
  ]) {
    const result = exec([...options, ...args], "private-input");
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("private-input");
  }
  for (const input of [" \n", "a\u0000b", "x".repeat(maxPromptLength + 1), Buffer.from([0xff])]) {
    const result = exec([...options, "-"], input);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr.length).toBeGreaterThan(0);
  }
  const account = exec([...options, "--account", "/status"], null);
  expect(account.exitCode).toBe(1);
  expect(account.stdout).toBe("");
  expect(account.stderr).toContain("HARNESS_URL");
});
