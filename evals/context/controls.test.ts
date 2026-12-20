import { expect, test } from "bun:test";
import { inspectWorkspace } from "../../packages/tools/src/index.ts";
import { fixture } from "./fixture.ts";
import { tasks } from "./tasks.ts";

test("each fixed starting snapshot has one verified repair and a detectable regression", async () => {
  for (const task of tasks) {
    const grades = [];
    for (const choice of task.alternatives) {
      using project = await fixture(task);
      const read = await inspectWorkspace(
        project.workspace,
        { tool: "read", path: "subject.ts", start: 1, end: 3 },
        AbortSignal.timeout(5000),
      );
      grades.push(project.verify(choice, read.files));
    }
    expect(grades.filter((result) => result.verified)).toHaveLength(1);
    expect(grades.some((result) => result.regressed)).toBe(true);
    expect(grades.some((result) => !result.regressed && !result.verified)).toBe(true);
  }
}, 30000);

test("an unavailable provider yields no score and a separate exit code", () => {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "evals/context/run.ts"], {
    env: {
      PATH: process.env.PATH,
      HARNESS_TEST_LOCAL_MODEL: "local/offline",
      HARNESS_TEST_LOCAL_URL: "http://127.0.0.1:1/v1",
    },
    cwd: `${import.meta.dir}/../..`,
    timeout: 12000,
  });
  expect(result.exitCode).toBe(69);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toContain("Local provider connection failed.");
}, 15000);
