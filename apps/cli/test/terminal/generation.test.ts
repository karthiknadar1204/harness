import { expect, test } from "bun:test";
import { generationEventSchema } from "@repo/contracts/generations";
import { generationOutput } from "../../src/terminal/generation.ts";
import { exit, terminalFixture } from "./pty.ts";

const local = [
  "--provider",
  "local",
  "--model",
  "local/tiny",
  "--base-url",
  "http://127.0.0.1:1/v1",
];

test("streamed model output is bounded, quoted, and cannot inject terminal commands", () => {
  const output = generationOutput();
  const callId = crypto.randomUUID();
  const first = output(
    generationEventSchema.parse({
      type: "text",
      callId,
      seq: 1,
      text: "Hi 👩‍💻\x1b[2J\n/exit\u202e",
    }),
  );
  expect(first).toContain("Untrusted model output");
  expect(first).toContain("│ Hi 👩‍💻\\u{1b}[2J\n│ /exit\\u{202e}");
  const second = output(
    generationEventSchema.parse({
      type: "text",
      callId,
      seq: 2,
      text: ` more ${"x".repeat(60000)}hidden`,
    }),
  );
  expect(second).toContain(" more ");
  expect(second).toContain("truncated");
  expect(second).not.toContain("hidden");
  const last = output(
    generationEventSchema.parse({
      type: "tool",
      callId,
      seq: 3,
      id: "a",
      name: "shell",
      input: { command: "secret" },
    }),
  );
  expect(last).toContain("Tool proposal");
  expect(last).not.toContain("secret");
});

test("the model preview limits rows across chunks and keeps the terminal outcome visible", () => {
  const output = generationOutput();
  const callId = crypto.randomUUID();
  for (const seq of [1, 2]) {
    output(
      generationEventSchema.parse({
        type: "text",
        callId,
        seq,
        text: "line\n".repeat(400),
      }),
    );
  }
  const end = output(
    generationEventSchema.parse({ type: "error", code: "cancelled", callId, seq: 3 }),
  );
  expect(end).toContain("truncated");
  expect(end).toContain("Cancelled.");
  expect(end.split("\n")).toHaveLength(515);
});

test("offline usage is local to the active conversation", () => {
  using terminal = terminalFixture();
  const result = terminal.interactive(
    terminal.repo,
    [],
    [
      { send: "/usage\r" },
      { expect: "No usage in this conversation." },
      { send: "/new\r" },
      { expect: "New conversation" },
      { send: "/usage\r" },
      { expect: "No usage in this conversation." },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  expect(result.text).not.toContain("Unknown command");
});

test("interactive status displays the explicitly selected provider and model", () => {
  using terminal = terminalFixture();
  const result = terminal.interactive(terminal.repo, local, [
    { send: "/status\r" },
    { expect: "Model" },
    { expect: "local/tiny" },
    { expect: "Inference" },
    { expect: "local" },
    { send: "/model\r" },
    { expect: "Model pinned by --model" },
    ...exit,
  ]);
  expect(result.code).toBe(0);
  expect(result.text).not.toContain("openai/gpt-5-mini");
});

test("a model prompt survives a concurrent conversation change before dispatch", () => {
  using terminal = terminalFixture();
  const result = terminal.interactive(terminal.repo, local, [
    { send: "draft" },
    { expect: "draft" },
    { exec: "/new" },
    { send: "\r" },
    { expect: "Conversation changed" },
    { expect: "draft" },
    { send: "\x03" },
    { expect: "Cancelled." },
    ...exit,
  ]);
  expect(result.code).toBe(0);
  expect(result.text).not.toContain("Untrusted model output");
});

const endpoint = process.env.HARNESS_TEST_LOCAL_URL;
const modelId = process.env.HARNESS_TEST_LOCAL_MODEL;

if (endpoint || modelId) {
  if (!endpoint || !modelId)
    throw new Error("Set both HARNESS_TEST_LOCAL_URL and HARNESS_TEST_LOCAL_MODEL.");
  const provider = ["--provider", "local", "--model", modelId, "--base-url", endpoint];
  const stream = [
    { send: "Count from 1 to 1000.\nWrite every number on its own line.\r" },
    { expect: "Untrusted model output" },
  ];

  test("a local response streams, completes, and stays with its conversation", () => {
    using terminal = terminalFixture();
    const result = terminal.interactive(terminal.repo, provider, [
      { send: "Reply only YES.\r" },
      { expect: "Untrusted model output" },
      { expect: "/help" },
      { send: "/usage\r" },
      { expect: "succeeded" },
      { expect: "cost unknown" },
      { send: "/new\r" },
      { expect: "New conversation" },
      { send: "/usage\r" },
      { expect: "No usage in this conversation." },
      ...exit,
    ]);
    expect(result.code).toBe(0);
  });

  test("Ctrl+C cancels streaming and restores the editor with a usage record", () => {
    using terminal = terminalFixture();
    const result = terminal.interactive(terminal.repo, provider, [
      ...stream,
      { send: "\x03" },
      { expect: "Cancelled." },
      { send: "/usage\r" },
      { expect: "cancelled" },
      ...exit,
    ]);
    expect(result.code).toBe(0);
    expect(result.text).not.toContain("Review action");
  });

  for (const [signal, code, status] of [
    ["SIGTERM", 143, "cancelled"],
    ["SIGHUP", 129, "uncertain"],
  ] as const) {
    test(`${signal} during generation restores terminal settings and records ${status}`, () => {
      using terminal = terminalFixture();
      const result = terminal.interactive(terminal.repo, provider, [...stream, { signal }]);
      expect(result.code).toBe(code);
      const reopened = terminal.interactive(
        terminal.repo,
        [],
        [{ send: "/usage\r" }, { expect: status }, ...exit],
      );
      expect(reopened.code).toBe(0);
    });
  }
}
