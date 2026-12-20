import { expect, test } from "bun:test";
import { modelIdSchema } from "@repo/contracts/models";
import { operationKeySchema } from "@repo/contracts/operations";
import { discoverWorkspace, workspaceIdentity } from "@repo/workspace";
import { openController } from "../../src/commands/registry.ts";
import { terminalJobs } from "../../src/terminal/jobs.ts";
import { exit, terminalFixture } from "./pty.ts";

const baseUrl = "http://127.0.0.1:1/v1";
const context = [
  "--provider",
  "local",
  "--model",
  "local/tiny",
  "--base-url",
  baseUrl,
  "--context",
];

test("jobs require an interactive terminal, explicit context and a plain question", () => {
  using t = terminalFixture();
  const run = (input: string) => t.launch(t.repo, ["exec", "--trust-root", t.repo, input], null);
  expect(run("/help").text).toContain("/background <question>");
  expect(run("/background private question").text).toContain("interactive terminal");
  const result = t.interactive(
    t.repo,
    [],
    [
      { send: "/background inspect shipping\r" },
      { expect: "provider and --context" },
      { send: "/background /run bun --version\r" },
      { expect: "plain text" },
      { send: "/background @history:entry share this\r" },
      { expect: "plain text" },
      { send: "/jobs\r" },
      { expect: "No background jobs" },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  expect(t.commands().map((row) => row.input)).toEqual(["/help", "/exit"]);
});

test("a failed loopback job remains inspectable after switching conversations and restarting", () => {
  using t = terminalFixture();
  const started = t.interactive(t.repo, context, [
    { send: "/mode code\r" },
    { expect: "Mode set to Code" },
    { send: "/background Which file computes shipping?\r" },
    { expect: "Started read-only job" },
    { expect: "· uncertain ·" },
    { send: "/mode\r" },
    { expect: "Current mode  Code" },
    { send: "/usage\r" },
    { expect: "delegation" },
    { send: "/new\r" },
    { expect: "New conversation" },
    { send: "/usage\r" },
    { expect: "No usage in this conversation" },
    ...exit,
  ]);
  const id = /Started read-only job ([\da-f-]{36})/.exec(Bun.stripANSI(started.text))?.[1];
  if (!id) throw new Error("Missing background conversation ID.");
  const reopened = t.interactive(
    t.repo,
    [],
    [
      { send: "/jobs\r" },
      { expect: "Which file computes shipping?" },
      { send: `/jobs show ${id.slice(0, 8)}\r` },
      { expect: "outcome unknown" },
      { send: `/open ${id}\r` },
      { expect: `Resumed conversation ${id} · ask` },
      { send: "/usage\r" },
      { expect: "Local · 1 call" },
      ...exit,
    ],
  );
  expect(reopened.code).toBe(0);
  expect(t.commands().some((row) => row.input.includes("shipping"))).toBe(false);
}, 15000);

test("two jobs leave the foreground available, accept cancellation after /new and drain on exit", async () => {
  using t = terminalFixture();
  using controller = await openController({
    workspace: await discoverWorkspace(t.repo),
    identity: workspaceIdentity(t.repo),
    settings: { profile: "local", profileModel: null, stateDir: t.state, configDir: t.config },
    managed: false,
    provider: {
      kind: "local",
      modelId: modelIdSchema.parse("local/tiny"),
      baseUrl,
      contextWindow: null,
    },
    withContext: true,
  });
  const notifications: string[] = [];
  const jobs = terminalJobs(controller, (text) => notifications.push(text));
  const initial = controller.readState();
  try {
    await jobs.execute("/background trace shipping", initial);
    await jobs.execute("/background trace discounts", initial);
    expect(await jobs.execute("/background one more", initial)).toContain("Two jobs");
    const records = controller.listJobs();
    expect(records.map((row) => row.status)).toEqual(["running", "running"]);
    const key = operationKeySchema.parse(crypto.randomUUID());
    controller.execute("/new", key, initial);
    const current = controller.readState();
    expect(current.conversationId).not.toBe(initial.conversationId);
    const id = records[0]?.id;
    if (!id) throw new Error("Missing job.");
    expect(await jobs.execute(`/jobs cancel ${id.slice(0, 8)}`, current)).toContain(
      "Cancellation requested",
    );
    expect(await jobs.execute("/jobs cancel deadbeef", current)).toContain("No unique job");
  } finally {
    await jobs.close();
  }
  expect(notifications).toHaveLength(2);
  expect(controller.listJobs().map((row) => row.status)).toEqual(["cancelled", "cancelled"]);
});
