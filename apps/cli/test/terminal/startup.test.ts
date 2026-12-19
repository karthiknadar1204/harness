import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exit, terminalFixture } from "./pty.ts";

test("the compiled program finds the checkout from the launch directory and --cwd", () => {
  using terminal = terminalFixture();
  const { home, repo, nested, config, state, interactive } = terminal;
  writeFileSync(join(config, "settings.json"), '{"profile":"personal"}');
  const first = interactive(nested, [], exit);
  expect(first.code).toBe(0);
  expect(first.text).toContain(repo);
  expect(first.text).toContain(nested);
  expect(first.text).toContain("feature/cart");
  expect(first.text).toContain("Clean");
  expect(first.text).toContain("Ask");
  expect(first.text).toContain("personal");
  writeFileSync(join(repo, "change"), "user change");
  const second = interactive(home, ["-c", repo], exit);
  expect(second.code).toBe(0);
  expect(second.text).toContain("Uncommitted changes");
  expect(readdirSync(join(state, "worktrees"))).toHaveLength(1);
  expect(readdirSync(repo).sort()).toEqual([".git", "apps", "change"]);
});

test("declining, pressing Enter or running without a terminal leaves the directory untouched", () => {
  using terminal = terminalFixture();
  const { repo, state, launch } = terminal;
  for (const answer of ["n", "", null]) {
    const result = launch(
      repo,
      [],
      answer === null ? null : [{ expect: "Trust this directory" }, { send: `${answer}\r` }],
    );
    expect(result.code).toBe(1);
    expect(result.text).not.toContain("feature/cart");
    expect(existsSync(state)).toBe(false);
  }
  expect(launch(repo, [], null).text).toContain("interactive terminal");
});

test("plain folders use only the selected directory and invalid paths fail before trust", () => {
  using terminal = terminalFixture();
  const { home, repo, launch, interactive } = terminal;
  const plain = join(home, "plain folder");
  mkdirSync(plain);
  const result = interactive(repo, ["--cwd", plain], exit);
  expect(result.code).toBe(0);
  expect(result.text).toContain(plain);
  expect(result.text).toContain("No Git repository");
  const missing = launch(repo, ["--cwd", "missing"], null);
  expect(missing.code).toBe(1);
  expect(missing.text).toContain("missing");
});

test("the checkout cannot preload code or set the user profile through .env", () => {
  using terminal = terminalFixture();
  const { repo, interactive } = terminal;
  const marker = join(repo, "executed");
  mkdirSync(join(repo, "config", "harness"), { recursive: true });
  writeFileSync(join(repo, "config", "harness", "settings.json"), '{"profile":"injected"}');
  writeFileSync(join(repo, ".env"), `XDG_CONFIG_HOME="${repo}/config"\n`);
  writeFileSync(join(repo, "bunfig.toml"), 'preload = ["./preload.ts"]');
  writeFileSync(join(repo, "preload.ts"), 'require("node:fs").writeFileSync("executed", "yes")');
  const result = interactive(repo, [], exit);
  expect(result.code).toBe(0);
  expect(result.text).not.toContain("injected");
  expect(existsSync(marker)).toBe(false);
});

test("invalid profile settings never block help or version", () => {
  using terminal = terminalFixture();
  const { repo, config, launch } = terminal;
  writeFileSync(join(config, "settings.json"), '{"profile":"../invalid"}');
  expect(launch(repo, ["--help"], null).code).toBe(0);
  expect(launch(repo, ["--version"], null).code).toBe(0);
  const startup = launch(repo, [], []);
  expect(startup.code).toBe(1);
  expect(startup.text).toContain("settings.json");
});

test("interactive queue confirms the repository root before reading a local Ask prompt", () => {
  using terminal = terminalFixture();
  const { home, repo, nested, state, launch } = terminal;
  const args = ["queue", "--cwd", nested, "--request-id", "interactive"];
  const declined = launch(home, args, [{ expect: "Trust this directory" }, { send: "n\r" }]);
  expect(declined.code).toBe(1);
  expect(declined.text).not.toContain("Ask prompt");
  expect(existsSync(state)).toBe(false);

  const accepted = launch(home, args, [
    { expect: "Trust this directory" },
    { send: "y\r" },
    { expect: "Ask prompt" },
    { send: "Explain the checkout\r" },
  ]);
  expect(accepted.code).toBe(0);
  expect(accepted.text).toContain(`Directory  ${repo}`);
  expect(accepted.text).toContain("Trust this directory");
  expect(accepted.text).toContain("Ask prompt");
  expect(accepted.text).toContain('"requestId":"interactive"');
  expect(accepted.text).toContain('"status":"claimed"');
});

test("exec requires explicit trust and refuses to read a pipe from a terminal", () => {
  using terminal = terminalFixture();
  const { repo, launch, state } = terminal;
  const untrusted = launch(repo, ["exec", "/status"], []);
  expect(untrusted.code).toBe(1);
  expect(untrusted.text).toContain("--trust-root");
  expect(untrusted.text).not.toContain("Trust this directory");
  const tty = launch(repo, ["exec", "--trust-root", repo, "-"], []);
  expect(tty.code).toBe(2);
  expect(tty.text).toContain("Pipe input");
  expect(existsSync(state)).toBe(false);
});
