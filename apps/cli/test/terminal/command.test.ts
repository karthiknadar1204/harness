import { expect, test } from "bun:test";
import { version } from "../../package.json";
import { run } from "./fixture.ts";

test("help and version skip workspace and settings discovery", () => {
  for (const flag of ["--help", "-h"]) {
    const result = run([flag, "--cwd", "/missing-harness-folder"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Usage: harness");
    expect(result.stdout).toContain("--cwd");
    expect(result.stderr).toBe("");
  }

  for (const flag of ["--version", "-v"]) {
    expect(run([flag])).toEqual({ stdout: `harness ${version}\n`, stderr: "", exitCode: 0 });
  }
});

test("invalid arguments fail with a diagnostic on stderr", () => {
  for (const args of [["--cwd"], ["-c"], ["--cwd="], ["--unknown"], ["unexpected"]]) {
    const result = run(args);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("harness --help");
  }
});
