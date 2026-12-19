import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareCheck, overall } from "../src/verdict.ts";

const path = "case.test.ts";
function run(body: string) {
  const cwd = mkdtempSync(join(tmpdir(), "harness-verdict-"));
  try {
    writeFileSync(join(cwd, path), `import {test,expect} from "bun:test";\n${body}`);
    const result = Bun.spawnSync([process.execPath, "test", "./case.test.ts"], {
      cwd,
      env: { NO_COLOR: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
    return { kind: "completed", exitCode: result.exitCode, stderr: result.stderr.toString() };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const passing = 'test("price",()=>expect(5).toBe(5));\n';
const failing = 'test("price",()=>expect(4).toBe(5));\n';
test("Bun checks separate fixed, unchanged and newly failing assertions", () => {
  const good = run(passing);
  const bad = run(failing);
  expect(compareCheck(path, good, good).verdict).toBe("passed");
  expect(compareCheck(path, bad, good).verdict).toBe("fixed");
  expect(compareCheck(path, bad, bad).verdict).toBe("pre-existing");
  const result = compareCheck(path, good, bad);
  expect(result.verdict).toBe("regressed");
  expect(result.failures[0]?.diagnostic).toContain("Expected: 5");
  expect(compareCheck(path, bad, run(failing.replace("(4)", "(3)"))).verdict).toBe("regressed");
  expect(compareCheck(path, good, run('throw Error("missing module");')).verdict).toBe("regressed");
});

test("a substituted or omitted test, a skip, or an early successful exit cannot prove a fix", () => {
  const bad = run(failing);
  expect(compareCheck(path, bad, run(passing.replace("price", "other"))).verdict).toBe(
    "unverified",
  );
  expect(compareCheck(path, bad, run("process.exit(0);")).verdict).toBe("unverified");
  expect(compareCheck(path, bad, run(passing.replace("test(", "test.skip("))).verdict).toBe(
    "skipped",
  );
  expect(overall(["passed", "fixed", "skipped"])).toBe("skipped");
  expect(overall(["unverified", "fixed", "regressed"])).toBe("regressed");
});
