import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fingerprint } from "@repo/contracts/operations";
import { bundledCatalogue } from "@repo/models/catalogue";
import { exit, terminalFixture } from "./pty.ts";

test("interactive commands share a conversation and restore the model on reopen", () => {
  using terminal = terminalFixture();
  const { repo, nested, interactive, commands } = terminal;
  const model = "anthropic/claude-sonnet-4.6";
  const first = interactive(
    repo,
    [],
    [
      { send: "/help\r" },
      { expect: "Commands" },
      { send: "/mode plan\r" },
      { expect: "Mode set to Plan." },
      { send: `/model ${model}\r` },
      { expect: `Model set to ${model}.` },
      ...exit,
    ],
  );
  expect(first.code).toBe(0);
  const second = interactive(
    nested,
    [],
    [
      { send: "/status\r" },
      { expect: "Project" },
      { expect: "Profile" },
      { expect: "Plan" },
      { expect: "Model" },
      { expect: model },
      { expect: "Connection" },
      { expect: "Account" },
      { expect: "Catalogue" },
      { expect: "Conversation" },
      { send: "/new\r" },
      { expect: "New conversation" },
      { send: "/status\r" },
      { expect: "Ask" },
      { expect: "openai/gpt-5-mini" },
      ...exit,
    ],
  );
  expect(second.code).toBe(0);
  const saved = commands();
  const initial = saved.find((command) => command.input === `/model ${model}`);
  const statuses = saved.filter((command) => command.input === "/status");
  expect(initial).toBeDefined();
  expect(statuses).toHaveLength(2);
  expect(statuses[0]?.conversation_id).toBe(initial?.conversation_id);
  expect(statuses[1]?.conversation_id).not.toBe(initial?.conversation_id);
});

test("a second terminal cannot redirect a draft or old history to a new conversation", () => {
  using terminal = terminalFixture();
  const result = terminal.interactive(
    terminal.repo,
    [],
    [
      { send: "/mode plan\r" },
      { expect: "Mode set to Plan." },
      { send: "my draft" },
      { expect: "my draft" },
      { exec: "/new" },
      { send: "\r" },
      { expect: "Conversation changed" },
      { expect: "my draft" },
      { send: "\x03" },
      { expect: "Cancelled." },
      { send: "\x1b[A\x1b[A/status\r" },
      { expect: "Conversation" },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  const saved = terminal.commands();
  expect(saved.map(({ input }) => input)).toEqual([
    "/mode plan",
    "/new",
    "/cancel",
    "/status",
    "/exit",
  ]);
  expect(saved[3]?.events[1]).toMatchObject({
    mode: "ask",
    conversationId: saved[1]?.conversation_id,
  });
});

test("a change of mode in another terminal requires resubmitting the draft", () => {
  using terminal = terminalFixture();
  const result = terminal.interactive(
    terminal.repo,
    [],
    [
      { send: "my draft" },
      { expect: "my draft" },
      { exec: "/mode plan" },
      { send: "\r" },
      { expect: "Conversation changed" },
      { expect: "Plan" },
      { send: " revised\r" },
      { expect: "Inference unavailable" },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  const saved = terminal.commands();
  expect(saved.map(({ input }) => input)).toEqual(["/mode plan", "my draft revised", "/exit"]);
});

test("the model picker supports search, selection and dismissal", () => {
  using terminal = terminalFixture();
  const { repo, interactive } = terminal;
  const model = "google/gemini-2.5-flash";
  const result = interactive(
    repo,
    [],
    [
      { send: "/model\r" },
      { expect: "Select a model" },
      { send: "gemini-2.5-flash\r" },
      { expect: `Model set to ${model}.` },
      { send: "/model\r" },
      { expect: "Select a model" },
      { send: "\x1b" },
      { expect: "Cancelled." },
      { send: "/status\r" },
      { expect: model },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
});

test("local commands still work when the picker contains only retired models", () => {
  using terminal = terminalFixture();
  const cache = join(terminal.home, ".cache", "harness", "models-v1");
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const fetchedAt = Date.now();
  const models = bundledCatalogue().models.map((model) => ({ ...model, deprecatedAt: fetchedAt }));
  const revision = fingerprint(models);
  writeFileSync(
    join(cache, `${fetchedAt}-${revision}.json`),
    JSON.stringify({ version: 1, models, revision, fetchedAt }),
    { mode: 0o600 },
  );
  const result = terminal.interactive(
    terminal.repo,
    [],
    [
      { send: "/status\r" },
      { expect: "No suitable default" },
      { send: "/model\r" },
      { expect: "Select a model" },
      { expect: "Model retired" },
      { send: "\x1b" },
      { expect: "Cancelled." },
      { send: "/help\r" },
      { expect: "Commands" },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  const status = terminal.commands().find(({ input }) => input === "/status");
  expect(status?.events[1]).toMatchObject({
    type: "status",
    model: null,
    catalogue: { source: "cache" },
  });
});

test("the editor preserves Unicode, pasted lines and history through a resize", () => {
  using terminal = terminalFixture();
  const { repo, interactive, commands } = terminal;
  const paste = "Check 消費税\n/exit\nRévision 🦀 👩‍💻 می\u200cخواهم";
  const result = interactive(
    repo,
    [],
    [
      { send: "First line\nSecond line\r" },
      { expect: "Inference unavailable" },
      { send: `\x1b[200~${paste}\x1b[201~` },
      { expect: "🦀" },
      { columns: 46 },
      { expect: "🦀" },
      { send: " please\r" },
      { expect: "Inference unavailable" },
      { send: "\x1b[A\r" },
      { expect: "Inference unavailable" },
      { columns: 100 },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  const reopened = interactive(
    repo,
    [],
    [
      { send: "\x1b[A" },
      { expect: "👩‍💻 می\u200cخواهم" },
      { send: "\r" },
      { expect: "Inference unavailable" },
      ...exit,
    ],
  );
  expect(reopened.code).toBe(0);
  expect(commands().map(({ input }) => input)).toEqual([
    "First line\nSecond line",
    `${paste} please`,
    `${paste} please`,
    "/exit",
    `${paste} please`,
    "/exit",
  ]);
});

test("recalled prompts escape terminal and bidirectional controls", () => {
  using terminal = terminalFixture();
  const { repo, launch, interactive } = terminal;
  const input = "Test 👩‍💻 \x1b[31m \u202equoted";
  expect(launch(repo, ["exec", "--trust-root", repo, input], null).code).toBe(3);
  const recalled = interactive(
    repo,
    [],
    [
      { send: "\x1b[A" },
      { expect: "Test 👩‍💻 \\u{1b}[31m \\u{202e}quoted" },
      { send: "\x03" },
      { expect: "Cancelled." },
      ...exit,
    ],
  );
  expect(recalled.code).toBe(0);
  expect(recalled.text).not.toContain(input);
});

test("Ctrl+C clears an unfinished prompt and Ctrl+D exits an empty editor", () => {
  using terminal = terminalFixture();
  const { repo, interactive, commands } = terminal;
  const result = interactive(
    repo,
    [],
    [
      { send: "unfinished" },
      { expect: "unfinished" },
      { send: "\x03" },
      { expect: "Cancelled." },
      { send: "/status\r" },
      { expect: "Conversation" },
      { send: "\x04" },
    ],
  );
  expect(result.code).toBe(0);
  const saved = commands();
  expect(saved.map(({ input }) => input)).toContain("/status");
  const cancellations = saved.filter(({ events }) => events[0].command === "cancel");
  expect(cancellations).toHaveLength(1);
  expect(cancellations[0]?.events[2].outcome).toBe("cancelled");
  expect(result.text).not.toContain("Inference unavailable");
});

for (const [signal, code, outcome] of [
  ["SIGTERM", 143, "cancelled"],
  ["SIGHUP", 129, "disconnected"],
] as const) {
  test(`${signal} restores the terminal and records a single ${outcome} outcome`, () => {
    using terminal = terminalFixture();
    const result = terminal.interactive(
      terminal.repo,
      [],
      [{ send: "still editing" }, { expect: "still editing" }, { signal }],
    );
    expect(result.code).toBe(code);
    const stops = terminal
      .commands()
      .filter(({ events }) => ["cancel", "disconnect"].includes(events[0].command));
    expect(stops).toHaveLength(1);
    expect(stops[0]?.events[2]).toMatchObject({ outcome, exitCode: code });
  });
}
