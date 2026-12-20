import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { journalVersion } from "@repo/session";
import { version } from "../../package.json";
import { executable, run } from "./fixture.ts";
import { terminalFixture } from "./pty.ts";

test("doctor works before project trust and excludes local identifiers and credentials", () => {
  using t = terminalFixture();
  const secret = crypto.randomUUID();
  writeFileSync(join(t.config, "settings.json"), `{invalid-${secret}`);
  writeFileSync(join(t.repo, ".env"), `XDG_STATE_HOME=${t.repo}\n`);
  writeFileSync(join(t.repo, "bunfig.toml"), 'preload = ["./preload.ts"]');
  writeFileSync(join(t.repo, "preload.ts"), 'require("node:fs").writeFileSync("ran", "1")');
  const before = readdirSync(t.repo);
  const result = Bun.spawnSync([executable, "doctor", "--json"], {
    cwd: t.repo,
    env: {
      HOME: t.home,
      PATH: t.repo,
      HARNESS_URL: `https://${secret}.invalid`,
      HARNESS_OPENAI_KEY: secret,
      DOCKER_HOST: `tcp://${secret}.invalid:2375`,
      DBUS_SESSION_BUS_ADDRESS: `tcp:host=${secret}.invalid,port=1`,
    },
    stdin: "ignore",
    timeout: 5000,
  });
  expect(result.exitCode).toBe(0);
  expect(result.stderr.toString()).toBe("");
  const text = result.stdout.toString();
  expect(text).not.toContain(secret);
  expect(text).not.toContain(t.home);
  const report = JSON.parse(text);
  const models = t.launch(t.repo, ["models", "--json"], null);
  expect(models.code).toBe(0);
  expect(report).toEqual({
    version,
    journalVersion,
    arch: process.arch,
    platform: process.platform,
    terminal: false,
    git: false,
    credentials: process.platform === "linux" ? false : expect.any(Boolean),
    sandbox: expect.any(Boolean),
    state: "creatable",
    catalogue: JSON.parse(models.text).models.length,
    offline: expect.arrayContaining([expect.stringContaining("loopback")]),
  });
  expect(report.catalogue).toBeGreaterThan(0);
  expect(readdirSync(t.repo)).toEqual(before);
  expect(existsSync(t.state)).toBe(false);
});

test("doctor recognizes an interactive terminal and reports offline requirements", () => {
  using t = terminalFixture();
  const result = t.launch(
    t.repo,
    ["doctor"],
    [{ expect: `Harness ${version}` }, { expect: "Offline" }],
  );
  expect(result.code).toBe(0);
  expect(result.text).toMatch(/Terminal +interactive/);
  expect(result.text).toMatch(/Git executable +found/);
  expect(result.text).toContain("require network access");
  expect(result.text).not.toContain("Trust this directory");
  expect(result.text).not.toContain(t.home);
  expect(existsSync(t.state)).toBe(false);
});

test("doctor checks existing storage permissions without repairing or migrating it", () => {
  using t = terminalFixture();
  const args = ["doctor", "--json"];
  expect(t.launch(t.repo, ["exec", "--trust-root", t.repo, "/status"], null).code).toBe(0);
  const ready = t.launch(t.repo, args, null);
  expect(ready.code).toBe(0);
  expect(JSON.parse(ready.text).state).toBe("ready");
  const journals = join(t.state, "journals");
  const before = readdirSync(journals);
  chmodSync(journals, 0o755);
  const blocked = t.launch(t.repo, args, null);
  expect(blocked.code).toBe(1);
  expect(JSON.parse(blocked.text).state).toBe("unavailable");
  expect(blocked.text).not.toContain(t.home);
  expect(blocked.text).not.toContain("Local history");
  expect(readdirSync(journals)).toEqual(before);
  expect(t.launch(t.repo, args, null).code).toBe(1);
}, 15000);

test("doctor refuses linked storage and leaves its target untouched", () => {
  using t = terminalFixture();
  mkdirSync(dirname(t.state), { recursive: true });
  symlinkSync(t.repo, t.state);
  const before = readdirSync(t.repo);
  const result = t.launch(t.repo, ["doctor"], null);
  expect(result.code).toBe(1);
  expect(result.text).toMatch(/State directory +unavailable/);
  expect(readdirSync(t.repo)).toEqual(before);
});

test("doctor accepts help and rejects extra arguments without echoing them", () => {
  const help = run(["doctor", "--help"]);
  expect(help.exitCode).toBe(0);
  expect(help.stdout).toContain("doctor [--json]");
  for (const args of [
    ["--json", "--json"],
    ["--account"],
    ["--cwd", "private-value"],
    ["private-value"],
  ]) {
    const result = run(["doctor", ...args]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("private-value");
  }
});
