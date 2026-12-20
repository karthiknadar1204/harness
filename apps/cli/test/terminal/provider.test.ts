import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { managedProvider } from "@repo/models/provider";
import { parseCommand } from "../../src/args.ts";
import { resolveProvider } from "../../src/commands/provider.ts";
import { executable } from "./fixture.ts";
import { terminalFixture } from "./pty.ts";

const direct = ["--provider", "direct", "--model", "openai/gpt-5-mini"];
const baseUrl = "http://127.0.0.1:48517/v1";
const local = ["--provider", "local", "--model", "local/tiny", "--base-url", baseUrl];
const set = ["provider", "set", "direct"];
const clear = ["provider", "clear", "direct"];

for (const prefix of [[], ["exec", "hello"]]) {
  const name = prefix.length ? "exec" : "interactive";

  test(`${name} distinguishes account access from inference`, () => {
    const parse = (...args: string[]) => parseCommand([...prefix, ...args]);
    expect(parse()).not.toHaveProperty("provider");
    expect(parse("--account")).not.toHaveProperty("provider");
    expect(parse("--account")).toMatchObject({ account: true });
    expect(parse("--provider", "managed")).toMatchObject({
      account: true,
      provider: { kind: "managed", modelId: null },
    });
    expect(parse("--model", "openai/gpt-5-mini")).toMatchObject({
      account: true,
      provider: { kind: "managed", modelId: "openai/gpt-5-mini" },
    });
    expect(parse(...direct)).toMatchObject({
      account: false,
      provider: { kind: "direct", modelId: "openai/gpt-5-mini" },
    });
    expect(parse(...local)).toMatchObject({
      account: false,
      provider: { kind: "local", modelId: "local/tiny", baseUrl },
    });
    expect(parse(...local, "--context-window", "8192")).toMatchObject({
      provider: { contextWindow: 8192 },
    });
  });

  test(`${name} rejects ambiguous or unsafe provider arguments before loading credentials`, () => {
    for (const args of [
      ["--provider", "unknown"],
      ["--context-window", "8192"],
      [...direct, "--context-window", "8192"],
      [...local, "--context-window", "0"],
      [...local, "--context-window", "1.5"],
      [...local, "--context-window", "9007199254740992"],
      ["--provider", "direct"],
      ["--provider", "direct", "--model", "anthropic/test"],
      ["--provider", "local", "--model", "local/tiny"],
      ["--provider", "local", "--model", "openai/gpt-5-mini", "--base-url", baseUrl],
      ["--provider", "managed", "--model", "local/tiny"],
      ["--model", "local/tiny"],
      ["--model", "invalid"],
      ["--base-url", baseUrl],
      [...direct, "--base-url", baseUrl],
      [...direct, "--account"],
      [...local, "--account"],
      [...direct, "--provider", "managed"],
      [...local, "--model", "local/other"],
      [...local.slice(0, -1), "http://127.0.0.1.example.org:1234/v1"],
    ])
      expect(() => parseCommand([...prefix, ...args])).toThrow();
  });
}

test("only an explicit managed selection uses the authenticated session", async () => {
  const token = crypto.randomUUID();
  const session = managedProvider("http://127.0.0.1:1", token);
  const managed = { kind: "managed", modelId: null } as const;
  expect(await resolveProvider(undefined, "test", session)).toBeNull();
  const selected = await resolveProvider(managed, "test", session);
  expect(selected).toBe(session);
  expect(JSON.stringify(selected)).not.toContain(token);
  await expect(resolveProvider(managed, "test", null)).rejects.toThrow("harness login");
});

function providerFixture() {
  const terminal = terminalFixture();
  const { repo, home, config } = terminal;
  function profile(name: string) {
    writeFileSync(join(config, "settings.json"), JSON.stringify({ profile: name }));
  }
  function run(args: string[], input: string, env: Record<string, string>) {
    const result = Bun.spawnSync([executable, ...args], {
      cwd: repo,
      env: {
        HOME: process.env.HARNESS_TEST_PROVIDER_VAULT === "1" ? process.env.HOME : home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_CACHE_HOME: join(home, ".cache"),
        XDG_STATE_HOME: join(home, ".local", "state"),
        PATH: process.env.PATH,
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
        ...env,
      },
      stdin: Buffer.from(input),
      timeout: 5000,
    });
    return { code: result.exitCode, text: result.stdout.toString() + result.stderr.toString() };
  }
  function status(options: string[], env: Record<string, string>) {
    return run(["exec", "--trust-root", repo, ...options, "/status"], "", env);
  }
  profile(crypto.randomUUID());
  return { ...terminal, profile, run, status };
}

test("setting a provider key refuses a TTY", () => {
  using cli = providerFixture();
  const tty = cli.launch(cli.repo, set, []);
  expect(tty.code).toBe(1);
  expect(tty.text).toContain("standard input");
  expect(existsSync(cli.state)).toBe(false);
});

test("provider credentials cannot be supplied in arguments", () => {
  using cli = providerFixture();
  for (const args of [
    [...set, "sensitive-input"],
    [...clear, "--key=sensitive-input"],
    ["login", ...direct],
    ["provider", "set", "managed"],
  ]) {
    const result = cli.run(args, "", {});
    expect(result.code).toBe(2);
    expect(result.text).not.toContain("sensitive-input");
  }
  expect(existsSync(cli.state)).toBe(false);
});

test("setting a provider key requires one nonempty line on standard input", () => {
  using cli = providerFixture();
  for (const input of [
    "",
    "sensitive-input\0",
    "sensitive-input\nsecond",
    "sensitive-input\n\n",
    "x".repeat(8193),
  ]) {
    const result = cli.run(set, input, {});
    expect(result.code).toBe(1);
    expect(result.text).not.toContain("sensitive-input");
  }
  expect(existsSync(cli.state)).toBe(false);
});

test("HARNESS_OPENAI_KEY is used only for direct inference and stays out of status", () => {
  using cli = providerFixture();
  const key = crypto.randomUUID();
  const selected = cli.status(direct, { HARNESS_OPENAI_KEY: key });
  expect(selected.code).toBe(0);
  expect(selected.text).toMatch(/Inference +direct/);
  expect(selected.text).not.toContain(key);
  const invalid = { HARNESS_OPENAI_KEY: "sensitive-input invalid", OPENAI_API_KEY: key };
  expect(cli.status([], invalid).text).toMatch(/Inference +Unavailable/);
  expect(cli.status(local, invalid).text).toMatch(/Inference +local/);
  const rejected = cli.status(direct, invalid);
  expect(rejected.code).toBe(1);
  expect(rejected.text).not.toContain("sensitive-input");
});

if (process.env.HARNESS_TEST_PROVIDER_VAULT === "1") {
  test("direct credentials are stored, resolved and cleared by profile", () => {
    using cli = providerFixture();
    const first = crypto.randomUUID();
    const token = crypto.randomUUID();
    cli.profile(first);
    try {
      const saved = cli.run(set, `${token}\r\n`, {});
      expect(saved.code).toBe(0);
      expect(saved.text).not.toContain(token);
      const status = cli.status(direct, {});
      expect(status.code).toBe(0);
      expect(status.text).not.toContain(token);
      expect(cli.status(direct, { HARNESS_OPENAI_KEY: "bad key" }).code).toBe(1);
      cli.profile(crypto.randomUUID());
      expect(cli.status(direct, { OPENAI_API_KEY: token }).code).toBe(1);
    } finally {
      cli.profile(first);
      expect(cli.run(clear, "", {}).code).toBe(0);
    }
    expect(cli.status(direct, {}).code).toBe(1);
  });
}
