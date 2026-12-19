import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountOrigin } from "../../src/auth/api.ts";
import { executable, run } from "./fixture.ts";

test("account commands are documented and reject workspace or credential arguments", () => {
  const help = run(["--help"]);
  for (const action of ["login", "whoami", "logout"]) {
    expect(help.stdout).toContain(action);
    for (const args of [
      [action, "--cwd", "."],
      [action, "private-input"],
    ]) {
      const result = run(args);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("takes no arguments");
      expect(result.stderr).not.toContain("private-input");
    }
  }
});

test("the account origin normalizes secure origins and allows local development", () => {
  expect(accountOrigin("https://Harness.example:443/")).toBe("https://harness.example");
  for (const name of ["localhost", "127.0.0.1", "[::1]"]) {
    expect(accountOrigin(`http://${name}:3000`)).toBe(`http://${name}:3000`);
  }
});

test("account commands reject unsafe origins before project discovery or login", () => {
  const home = mkdtempSync(join(tmpdir(), "harness account "));
  try {
    const inputs: [string, string][] = [
      ["login", "http://localhost.example"],
      ["whoami", "http://192.168.1.100"],
      ["logout", "https://user:private-input@example.com"],
      ["login", "https://example.com/api"],
      ["whoami", "https://example.com?key=private-input"],
      ["logout", "https://example.com#private-input"],
      ["login", "file:///private-input"],
    ];
    for (const [command, origin] of inputs) {
      const result = Bun.spawnSync([executable, command], {
        cwd: home,
        env: { HOME: home, HARNESS_URL: origin },
        stdin: "ignore",
        timeout: 5000,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.toString()).toContain("HARNESS_URL");
      expect(result.stderr.toString()).not.toContain("private-input");
    }
    expect(existsSync(join(home, ".local", "state", "harness"))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("interactive account access requires workspace confirmation before verifying credentials", () => {
  const home = mkdtempSync(join(tmpdir(), "harness account "));
  try {
    const result = Bun.spawnSync([executable, "--account"], {
      cwd: home,
      env: { HOME: home, PATH: process.env.PATH, HARNESS_URL: "invalid" },
      stdin: "ignore",
      timeout: 5000,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("interactive terminal");
    expect(result.stderr.toString()).not.toContain("HARNESS_URL");
    expect(existsSync(join(home, ".local", "state"))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
