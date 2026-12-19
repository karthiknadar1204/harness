import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executable } from "./fixture.ts";

const homes: string[] = [];
const pty = "import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))";

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness terminal ")));
  homes.push(home);
  const repo = join(home, "shop");
  const nested = join(repo, "apps", "store");
  const config = join(home, ".config", "harness");
  const state = join(home, ".local", "state", "harness");
  const env = { PATH: process.env.PATH, HOME: home, TERM: "xterm" };
  mkdirSync(nested, { recursive: true });
  mkdirSync(config, { recursive: true });
  const init = Bun.spawnSync(["git", "init", "-b", "feature/cart", repo], { env });
  if (!init.success) throw new Error(init.stderr.toString());

  function launch(cwd: string, args: string[], answer: string | null) {
    const command = answer === null ? [executable] : ["python3", "-I", "-c", pty, executable];
    const result = Bun.spawnSync([...command, ...args], {
      cwd,
      env,
      stdin: answer === null ? "ignore" : Buffer.from(`${answer}\n`),
      timeout: 5000,
    });
    return {
      code: result.exitCode,
      text: result.stdout.toString() + result.stderr.toString(),
    };
  }
  return { home, repo, nested, config, state, launch };
}

test("the compiled program finds the checkout from the launch directory and --cwd", () => {
  const { home, repo, nested, config, state, launch } = fixture();
  writeFileSync(join(config, "settings.json"), '{"profile":"personal"}');
  const first = launch(nested, [], "yes");
  expect(first.code).toBe(0);
  expect(first.text).toContain(repo);
  expect(first.text).toContain(nested);
  expect(first.text).toContain("feature/cart");
  expect(first.text).toContain("Clean");
  expect(first.text).toContain("Ask");
  expect(first.text).toContain("personal");
  writeFileSync(join(repo, "change"), "user change");
  const second = launch(home, ["-c", repo], "y");
  expect(second.code).toBe(0);
  expect(second.text).toContain("Uncommitted changes");
  expect(readdirSync(join(state, "worktrees"))).toHaveLength(1);
  expect(readdirSync(repo).sort()).toEqual([".git", "apps", "change"]);
});

test("declining, pressing Enter or running without a terminal leaves the directory untouched", () => {
  const { repo, state, launch } = fixture();
  for (const answer of ["n", "", null]) {
    const result = launch(repo, [], answer);
    expect(result.code).toBe(1);
    expect(result.text).not.toContain("feature/cart");
    expect(existsSync(state)).toBe(false);
  }
  expect(launch(repo, [], null).text).toContain("interactive terminal");
});

test("plain folders use only the selected directory and invalid paths fail before trust", () => {
  const { home, repo, launch } = fixture();
  const plain = join(home, "plain folder");
  mkdirSync(plain);
  const result = launch(repo, ["--cwd", plain], "y");
  expect(result.code).toBe(0);
  expect(result.text).toContain(plain);
  expect(result.text).toContain("No Git repository");
  const missing = launch(repo, ["--cwd", "missing"], null);
  expect(missing.code).toBe(1);
  expect(missing.text).toContain("missing");
});

test("the checkout cannot preload code or set the user profile through .env", () => {
  const { repo, launch } = fixture();
  const marker = join(repo, "executed");
  mkdirSync(join(repo, "config", "harness"), { recursive: true });
  writeFileSync(join(repo, "config", "harness", "settings.json"), '{"profile":"injected"}');
  writeFileSync(join(repo, ".env"), `XDG_CONFIG_HOME="${repo}/config"\n`);
  writeFileSync(join(repo, "bunfig.toml"), 'preload = ["./preload.ts"]');
  writeFileSync(join(repo, "preload.ts"), 'require("node:fs").writeFileSync("executed", "yes")');
  const result = launch(repo, [], "y");
  expect(result.code).toBe(0);
  expect(result.text).not.toContain("injected");
  expect(existsSync(marker)).toBe(false);
});

test("invalid profile settings never block help or version", () => {
  const { repo, config, launch } = fixture();
  writeFileSync(join(config, "settings.json"), '{"profile":"../invalid"}');
  expect(launch(repo, ["--help"], null).code).toBe(0);
  expect(launch(repo, ["--version"], null).code).toBe(0);
  const startup = launch(repo, [], "y");
  expect(startup.code).toBe(1);
  expect(startup.text).toContain("settings.json");
});

test("interactive queue confirms the repository root before reading a local Ask prompt", () => {
  const { home, repo, nested, state, launch } = fixture();
  const args = ["queue", "--cwd", nested, "--request-id", "interactive"];
  const declined = launch(home, args, "n");
  expect(declined.code).toBe(1);
  expect(declined.text).not.toContain("Ask prompt");
  expect(existsSync(state)).toBe(false);

  const accepted = launch(home, args, "yes\nExplain the checkout");
  expect(accepted.code).toBe(0);
  expect(accepted.text).toContain(`Directory  ${repo}`);
  expect(accepted.text).toContain("Trust this directory");
  expect(accepted.text).toContain("Ask prompt");
  expect(accepted.text).toContain('"requestId":"interactive"');
  expect(accepted.text).toContain('"status":"claimed"');
});
