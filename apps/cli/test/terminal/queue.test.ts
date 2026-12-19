import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectionReceiptSchema } from "@repo/contracts/models";
import { maxPromptLength } from "@repo/contracts/operations";
import { z } from "zod";
import { executable, run } from "./fixture.ts";

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness queue ")));
  homes.push(home);
  const project = join(home, "workspace");
  const state = join(home, ".local", "state", "harness");
  mkdirSync(project);

  function launch(args: string[]) {
    const child = Bun.spawn([executable, "queue", ...args], {
      cwd: project,
      env: { HOME: home, HARNESS_URL: "invalid" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 8000,
    });

    return async (input: string) => {
      child.stdin.write(input);
      child.stdin.end();
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        child.stdout.text(),
        child.stderr.text(),
      ]);
      return { exitCode, stdout, stderr };
    };
  }
  const queue = (args: string[]) => launch(["--trust-root", project, ...args]);
  return { home, project, state, launch, queue };
}

const receiptSchema = z.strictObject({
  requestId: z.string(),
  conversationId: z.uuid(),
  taskId: z.uuid(),
  turnId: z.uuid(),
  operationId: z.uuid(),
  status: z.literal("claimed"),
  model: selectionReceiptSchema,
  replayed: z.boolean(),
});

function readReceipt(result: { exitCode: number; stdout: string; stderr: string }) {
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  return receiptSchema.parse(JSON.parse(result.stdout));
}

test("concurrent processes create one turn and replay it across restarts", async () => {
  const { queue } = fixture();
  const args = ["--request-id", "retry-1"];
  const prompt = "Where is the\nreceipt total calculated?";
  const submissions = Array.from({ length: 8 }, () => queue(args));
  const results = await Promise.all(submissions.map((run) => run(prompt)));
  const receipts = results.map(readReceipt);
  const created = receipts.find((receipt) => !receipt.replayed);
  if (!created) throw new Error("No initial submission.");
  expect(created.requestId).toBe("retry-1");
  expect(receipts.filter((receipt) => !receipt.replayed)).toHaveLength(1);
  for (const receipt of receipts)
    expect(receipt).toEqual({ ...created, replayed: receipt.replayed });
  const retry = readReceipt(await queue(args)(prompt));
  expect(retry).toEqual({ ...created, replayed: true });

  const changed = await queue(args)("sensitive-input");
  expect(changed.exitCode).toBe(1);
  expect(changed.stdout).toBe("");
  expect(changed.stderr).toContain("conflict");
  expect(changed.stderr).not.toContain("sensitive-input");

  const busy = await queue(["--request-id", "retry-2", "--conversation", created.conversationId])(
    prompt,
  );
  expect(busy.exitCode).toBe(1);
  expect(busy.stderr).toContain("busy");

  const fresh = readReceipt(await queue([])(prompt));
  expect(fresh.requestId).not.toBe(created.requestId);
  expect(fresh.turnId).not.toBe(created.turnId);
  expect(fresh.conversationId).not.toBe(created.conversationId);
  expect(fresh.replayed).toBe(false);
}, 15_000);

test("piped input requires explicit trust of the exact canonical project root", async () => {
  const { project, state, launch } = fixture();
  for (const args of [[], ["--trust-root", "."], ["--trust-root", `${project}/..`]]) {
    const result = await launch(args)("Ask this");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--trust-root");
    expect(existsSync(state)).toBe(false);
  }
});

test("invalid prompts and identifiers fail privately before registering a workspace", async () => {
  const { state, queue } = fixture();
  const invalid: [string[], string][] = [
    [[], ""],
    [[], " \t\n"],
    [[], "sensitive-input\0hidden"],
    [[], "sensitive-input".repeat(6000)],
    [["--request-id", "invalid key"], "sensitive-input"],
    [["--conversation", "invalid"], "sensitive-input"],
  ];
  for (const [args, prompt] of invalid) {
    const result = await queue(args)(prompt);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("sensitive-input");
    expect(existsSync(state)).toBe(false);
  }
  readReceipt(await queue([])("a".repeat(maxPromptLength)));
});

test("an unknown conversation cannot silently start a new conversation", async () => {
  const { queue } = fixture();
  const result = await queue(["--conversation", crypto.randomUUID()])("continue");
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("not found");
});

test("queue options and prompt arguments cannot be used outside the intended command", () => {
  for (const args of [
    ["login", "--account"],
    ["--account", "--account"],
    ["login", "--request-id", "key"],
    ["whoami", "--trust-root", "/tmp"],
    ["queue", "sensitive-input"],
    ["queue", "--trust-root", ".", "--trust-root", "/tmp"],
  ]) {
    const result = run(args);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).not.toContain("sensitive-input");
  }
});

test("a profile change affects future requests while the original receipt stays pinned", async () => {
  const { home, queue } = fixture();
  const directory = join(home, ".config", "harness");
  mkdirSync(directory, { recursive: true });
  const configure = (model: string) =>
    writeFileSync(
      join(directory, "settings.json"),
      JSON.stringify({ profile: "work", profiles: { work: { model } } }),
    );
  const args = ["--request-id", "pinned"];
  const prompt = "Explain how sessions are persisted.";
  configure("anthropic/claude-sonnet-4.6");
  const original = readReceipt(await queue(args)(prompt));
  expect(original.model).toMatchObject({
    source: "profile",
    id: "anthropic/claude-sonnet-4.6",
    connection: "local",
  });
  configure("openai/gpt-5-mini");
  expect(readReceipt(await queue(args)(prompt))).toEqual({ ...original, replayed: true });
  const fresh = readReceipt(await queue([])(prompt));
  expect(fresh.model).toMatchObject({ source: "profile", id: "openai/gpt-5-mini" });
  const explicit = ["--model", "google/gemini-2.5-flash", "--request-id", "chosen"];
  const chosen = readReceipt(await queue(explicit)(prompt));
  expect(chosen.model).toMatchObject({ source: "explicit", id: "google/gemini-2.5-flash" });
  expect(
    (await queue(["--model", "openai/gpt-5-mini", "--request-id", "chosen"])(prompt)).stderr,
  ).toContain("conflict");
  expect((await queue(["--model", "vendor/absent"])(prompt)).stderr).toContain("unavailable");
  expect((await queue(["--model", "vendor/absent-batch"])(prompt)).stderr).toContain("--model");
});
