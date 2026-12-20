import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { terminalFixture } from "./pty.ts";

test("local request windows cover plain and contextual prompts before provider dispatch", () => {
  using t = terminalFixture();
  const run = (...args: string[]) =>
    t.launch(t.repo, ["exec", "--trust-root", t.repo, ...args], null);
  const small = [
    "--provider",
    "local",
    "--model",
    "local/small",
    "--base-url",
    "http://127.0.0.1:1/v1",
    "--context-window",
    "1024",
  ];
  const question = "Find where total is defined";
  expect(run(...small, "/status").text).toContain("1,024 local model window");
  expect(run(...small, "🙂".repeat(250)).text).toContain("Narrow the task");
  const blocked = run(...small, "--context", "--request-id", "small", question);
  expect(blocked.code).toBe(1);
  expect(blocked.text).toContain("choose a larger model");
  expect(run(...small, "--context", "--request-id", "small", question)).toEqual(blocked);
  expect(run("/usage").text).toContain("No usage");
  expect(run("/context").text).toContain("exceeds the context budget");
  const large = [...small.slice(0, -1), "8192", "--context"];
  expect(run(...large, "--request-id", "small", question).text).toContain("conflict");
  expect(run(...large, question).text).toContain("outcome unknown");
  const report = run("/context 1");
  expect(report.code).toBe(0);
  expect(report.text).toContain("local/small · window 8192 · reserved output 1536 · margin 820");
  expect(report.text).toContain("/5836 tokens");
  expect(report.text).toContain("Provider token counts unavailable");
  expect(report.text).not.toContain(question);
  expect(run("/context 2").code).toBe(1);
}, 15000);

test("a manifest shows candidates separately and refuses stale results after a branch switch", () => {
  using t = terminalFixture();
  const run = (...args: string[]) =>
    t.launch(t.repo, ["exec", "--trust-root", t.repo, ...args], null);
  writeFileSync(join(t.repo, "price.ts"), 'export const formatCents = () => "internal-literal";');
  writeFileSync(join(t.repo, ".gitignore"), "invisible.ts");
  writeFileSync(join(t.repo, "invisible.ts"), "export const formatCents = 0;");
  const submit = run(
    "--provider",
    "local",
    "--model",
    "local/tiny",
    "--base-url",
    "http://127.0.0.1:1/v1",
    "--context",
    "Find formatCents",
  );
  expect(submit.code).toBe(1);
  expect(submit.text).toContain("outcome unknown");
  const manifest = () => run("--request-id", "same-manifest", "/context");
  const first = manifest();
  expect(first.code).toBe(0);
  expect(first.text).toContain("Repository map · 1 candidate · 0 verified against source");
  expect(first.text).toContain("candidate · price.ts");
  expect(first.text).toMatch(/repository map · \d+/);
  expect(first.text).not.toMatch(/internal-literal|invisible/);
  const branch = Bun.spawnSync(["git", "switch", "-c", "alternate"], {
    cwd: t.repo,
    env: { PATH: process.env.PATH, HOME: t.home, GIT_CONFIG_NOSYSTEM: "1" },
  });
  expect(branch.success).toBe(true);
  const stale = manifest();
  expect(stale.code).toBe(1);
  expect(stale.text).toContain("Checkout or dependencies changed");
  expect(stale.text).not.toContain("price.ts");
}, 15000);

test("context needs explicit inference, reports the pinned model, and denies unreviewed approval", () => {
  using t = terminalFixture();
  const run = (...args: string[]) =>
    t.launch(t.repo, ["exec", "--trust-root", t.repo, ...args], null);
  expect(run("--context", "/status").code).toBe(2);
  const provider = [
    "--provider",
    "local",
    "--model",
    "local/tiny",
    "--base-url",
    "http://127.0.0.1:1/v1",
  ];
  const status = run(...provider, "--context", "--json", "/status");
  expect(status.code).toBe(0);
  expect(JSON.parse(status.text.split("\n")[1] ?? "")).toMatchObject({
    type: "status",
    model: null,
    inference: { kind: "local", modelId: "local/tiny", withContext: true },
  });
  expect(run(...provider, "/status").text).toMatch(/Project reads +Disabled/);
  expect(run("/approve-plan unknown").code).toBe(1);
  expect(run("/context").text).toContain("No context");
  expect(run("/mode").text).toContain("Current mode  Ask");
});

test("explicit context selects a single scoped history page before dispatch", () => {
  using t = terminalFixture();
  const run = (...args: string[]) =>
    t.launch(t.repo, ["exec", "--trust-root", t.repo, ...args], null);
  const provider = [
    "--provider",
    "local",
    "--model",
    "local/tiny",
    "--base-url",
    "http://127.0.0.1:1/v1",
  ];
  expect(run(`${"x".repeat(2048)}Inspect the invoice`).code).toBe(3);
  const id = run("/history").text.match(/prompt-[a-f0-9]{64}/)?.[0];
  if (!id) throw new Error("Missing entry ID");
  const prompt = `@history:${id}:2 Review it`;
  expect(run(...provider, prompt).text).toContain("requires --context");
  expect(run(...provider, "--context", `@history:${id}:3 Review`).text).toContain("unavailable");
  expect(run(...provider, "--context", `@history:${id}`).text).toContain("question");
  expect(run("/usage").text).toContain("No usage");
  expect(run(...provider, "--context", prompt).text).toContain("outcome unknown");
  const manifest = run("/context").text;
  expect(manifest).toContain(`history ${id} · page 2/2`);
  expect(manifest).not.toContain("Inspect the invoice");
  expect(run("/new").code).toBe(0);
  expect(run(...provider, "--context", prompt).text).toContain("unavailable");
  expect(run("/usage").text).toContain("No usage");
}, 15000);

test("a local disconnection is replayable without blocking future prompts or sending the prompt elsewhere", () => {
  using t = terminalFixture();
  const run = (key: string, prompt: string) =>
    t.launch(
      t.repo,
      [
        "exec",
        "--trust-root",
        t.repo,
        "--provider",
        "local",
        "--context",
        "--model",
        "local/tiny",
        "--base-url",
        "http://127.0.0.1:1/v1",
        "--request-id",
        key,
        prompt,
      ],
      null,
    );
  const first = run("offline", "Read a test");
  expect(first.code).toBe(1);
  expect(first.text).toContain("outcome unknown");
  expect(run("offline", "Read a test")).toEqual(first);
  expect(run("offline", "new prompt").text).toContain("conflict");
  expect(run("second", "new prompt").text).toContain("outcome unknown");
  const report = run("manifest", "/context");
  expect(report.code).toBe(0);
  expect(report.text).toContain("second · ask · uncertain");
  expect(report.text).toContain("root listing");
  expect(report.text).not.toContain("new prompt");
});
