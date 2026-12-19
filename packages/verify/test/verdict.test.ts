import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareCheck, overall } from "../src/verdict.ts";

const path = "case.test.ts";
async function run(body: string) {
  const cwd = mkdtempSync(join(tmpdir(), "harness-verdict-"));
  try {
    writeFileSync(join(cwd, path), `import {test,expect} from "bun:test";\n${body}`);
    const child = Bun.spawn([process.execPath, "test", "./case.test.ts"], {
      cwd,
      env: { NO_COLOR: "1" },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      timeout: 5000,
    });
    const [exitCode, stderr] = await Promise.all([child.exited, child.stderr.text()]);
    expect(child.signalCode, stderr).toBeNull();
    return { kind: "completed", exitCode, stderr };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const passing = 'test("price",()=>expect(5).toBe(5));\n';
const failing = 'test("price",()=>expect(4).toBe(5));\n';

test("Bun failure recaps preserve each failure once while duplicate test names stay ambiguous", async () => {
  const suite = 'for (let i=0;i<21;i++) test("case "+i,()=>expect(i).toBe(i));\n';
  const good = await run(suite + passing);
  const bad = await run(suite + failing);
  const multiple = await run(suite + failing + failing.replace("price", "refund"));
  const duplicate = await run(suite + failing + failing);
  expect(bad.stderr).toContain("1 tests failed:");
  expect(compareCheck(path, bad, good).verdict).toBe("fixed");
  expect(compareCheck(path, good, bad).verdict).toBe("regressed");
  expect(compareCheck(path, bad, multiple).failures.map((failure) => failure.name)).toEqual([
    "refund",
  ]);
  expect(compareCheck(path, duplicate, good).verdict).toBe("unverified");
});

test("Bun checks separate fixed, unchanged and newly failing assertions", async () => {
  const good = await run(passing);
  const bad = await run(failing);
  expect(compareCheck(path, good, good).verdict, JSON.stringify(good)).toBe("passed");
  expect(compareCheck(path, bad, good).verdict).toBe("fixed");
  expect(compareCheck(path, bad, bad).verdict).toBe("pre-existing");
  const result = compareCheck(path, good, bad);
  expect(result.verdict).toBe("regressed");
  expect(result.failures[0]?.diagnostic).toContain("Expected: 5");
  const changed = await run(failing.replace("(4)", "(3)"));
  const missing = await run('throw Error("missing module");');
  expect(compareCheck(path, bad, changed).verdict).toBe("regressed");
  expect(compareCheck(path, good, missing).verdict).toBe("regressed");
});

test("a substituted or omitted test, a skip, or an early successful exit cannot prove a fix", async () => {
  const bad = await run(failing);
  expect(compareCheck(path, bad, bad).verdict, JSON.stringify(bad)).toBe("pre-existing");
  const renamed = await run(passing.replace("price", "other"));
  const early = await run("process.exit(0);");
  const skipped = await run(passing.replace("test(", "test.skip("));
  expect(compareCheck(path, bad, renamed).verdict).toBe("unverified");
  expect(compareCheck(path, bad, early).verdict).toBe("unverified");
  expect(compareCheck(path, bad, skipped).verdict, JSON.stringify(skipped)).toBe("skipped");
  expect(overall(["passed", "fixed", "skipped"])).toBe("skipped");
  expect(overall(["unverified", "fixed", "regressed"])).toBe("regressed");
});
