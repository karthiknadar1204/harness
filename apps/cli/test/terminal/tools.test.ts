import { expect, test } from "bun:test";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandboxImage } from "@repo/workspace/sandbox";
import { exit, terminalFixture } from "./pty.ts";

const installed =
  Boolean(Bun.which("docker")) &&
  Bun.spawnSync(
    ["docker", "--host=unix:///var/run/docker.sock", "image", "inspect", sandboxImage],
    { stdin: "ignore", timeout: 5000 },
  ).success;

const codeMode = [{ send: "/mode code\r" }, { expect: "Mode set to Code." }];
const review = [
  { expect: "Review action" },
  { expect: "Network" },
  { expect: "disabled" },
  { expect: "Approve once" },
];

test("Ask and Plan display filtered file data and deny writes, processes and private paths", () => {
  using terminal = terminalFixture();
  const { home, repo, interactive } = terminal;
  writeFileSync(join(repo, "note.txt"), "public line\nAPI_KEY=never-print-this");
  writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
  writeFileSync(join(repo, "ignored.txt"), "ignored data");
  writeFileSync(join(repo, ".env"), "sensitive data");
  writeFileSync(join(home, "outside.txt"), "external data");
  symlinkSync(join(home, "outside.txt"), join(repo, "alias.txt"));
  const actions = [
    { send: "/read note.txt\r" },
    { expect: "Untrusted file" },
    { expect: "public line" },
    { expect: "[REDACTED]" },
    { send: "/create denied.txt example\r" },
    { expect: "Denied" },
    { send: "/run bun --version\r" },
    { expect: "Denied" },
  ];
  const result = interactive(
    repo,
    [],
    [
      ...actions,
      { send: "/mode plan\r" },
      { expect: "Mode set to Plan." },
      ...actions,
      { send: "/read ignored.txt\r" },
      { expect: "Denied" },
      { send: "/read .env\r" },
      { expect: "Denied" },
      { send: "/read alias.txt\r" },
      { expect: "Denied" },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  for (const text of [
    "never-print-this",
    "ignored data",
    "sensitive data",
    "external data",
    "Review action",
  ]) {
    expect(result.text).not.toContain(text);
  }
  expect(existsSync(join(repo, "denied.txt"))).toBe(false);
  expect(terminal.commands().map((row) => row.input)).toEqual(["/mode plan", "/exit"]);
});

test("a Code approval creates one exact file and grants no permission to repeat or overwrite", () => {
  using terminal = terminalFixture();
  const { repo, interactive } = terminal;
  const content = "Checked résumé";
  const result = interactive(
    repo,
    [],
    [
      ...codeMode,
      { send: `\x1b[200~/create approved.txt ${content}\x1b[201~\r` },
      ...review,
      { expect: "approved.txt" },
      { expect: content },
      { send: "y" },
      { expect: "Created" },
      { send: "/create approved.txt replace\r" },
      { expect: "Denied" },
      { send: "/create rejected.txt refuse\r" },
      ...review,
      { send: "n" },
      { expect: "Denied" },
      { send: "/create cancelled.txt stop\r" },
      ...review,
      { send: "\x03" },
      { expect: "Cancelled." },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  expect(readFileSync(join(repo, "approved.txt"), "utf8")).toBe(content);
  expect(existsSync(join(repo, "rejected.txt"))).toBe(false);
  expect(existsSync(join(repo, "cancelled.txt"))).toBe(false);
  expect(JSON.stringify(terminal.commands())).not.toContain(content);
});

test("a mode change by another process invalidates the open approval", () => {
  using terminal = terminalFixture();
  const result = terminal.interactive(
    terminal.repo,
    [],
    [
      ...codeMode,
      { send: "/create stale.txt old\r" },
      ...review,
      { exec: "/mode plan" },
      { send: "y" },
      { expect: "Action changed" },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  expect(existsSync(join(terminal.repo, "stale.txt"))).toBe(false);
});

test("scripts cannot approve local tools or expose their input through command history", () => {
  using terminal = terminalFixture();
  const { repo, launch } = terminal;
  const exec = (input: string) => launch(repo, ["exec", "--trust-root", repo, input], null);
  writeFileSync(join(repo, "source.txt"), "private script data");
  expect(exec("/mode code").code).toBe(0);
  for (const input of [
    "/read source.txt",
    "/create denied.txt private script data",
    "/run bun --version",
  ]) {
    const result = exec(input);
    expect(result.code).toBe(1);
    expect(result.text).toContain("interactive terminal");
    expect(result.text).not.toContain("private script data");
  }
  expect(existsSync(join(repo, "denied.txt"))).toBe(false);
  expect(terminal.commands().map((row) => row.input)).toEqual(["/mode code", "", "", ""]);
});

test("an approved Bun command runs in the pinned container or reports missing isolation", () => {
  using terminal = terminalFixture();
  const result = terminal.interactive(
    terminal.repo,
    [],
    [
      ...codeMode,
      { send: "/run bun --version\r" },
      ...review,
      { expect: "/workspace" },
      { expect: "--version" },
      { send: "y" },
      ...(installed
        ? [{ expect: "Process exited" }, { expect: "1.3.3" }]
        : [{ expect: "Isolation unavailable" }]),
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  expect(terminal.commands().map((row) => row.input)).toEqual(["/mode code", "/exit"]);
});

test("approvals cannot skip unseen pages or accept a pasted answer", () => {
  using terminal = terminalFixture();
  const text = `${"m".repeat(3900)} final text`;
  const result = terminal.interactive(
    terminal.repo,
    [],
    [
      ...codeMode,
      { columns: 48 },
      { send: `\x1b[200~/create long.txt ${text}\x1b[201~\r` },
      { expect: "Page 1 of 4" },
      { send: "\x1b[B".repeat(10) },
      { expect: "Page 2 of 4" },
      { send: "y\x1b[B" },
      { expect: "Page 3 of 4" },
      { send: "\x1b[B" },
      { expect: "Page 4 of 4" },
      { expect: "Approve once" },
      { send: "\x1b[200~y\x1b[201~n" },
      { expect: "Denied" },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  expect(existsSync(join(terminal.repo, "long.txt"))).toBe(false);
});

test.skipIf(!installed)("Ctrl+C stops the isolated program and restores the prompt", () => {
  using terminal = terminalFixture();
  const { repo, interactive } = terminal;
  writeFileSync(join(repo, "wait.ts"), "setInterval(()=>{},1000);");
  const result = interactive(
    repo,
    [],
    [
      ...codeMode,
      { send: "/run bun ./wait.ts\r" },
      ...review,
      { expect: "wait.ts" },
      { send: "y" },
      { expect: "Running locally" },
      { send: "\x03" },
      { expect: "Cancelled." },
      { send: "/status\r" },
      { expect: "Conversation" },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
});

test("denied script retries preserve the request key without retaining tool arguments", () => {
  using terminal = terminalFixture();
  const run = (input: string) =>
    terminal.launch(
      terminal.repo,
      ["exec", "--trust-root", terminal.repo, "--request-id", "reserved", input],
      null,
    );
  const denied = run("/create denied.txt confidential");
  expect(denied.code).toBe(1);
  expect(run("/create denied.txt confidential")).toEqual(denied);
  const conflict = run("/mode code");
  expect(conflict.code).toBe(1);
  expect(conflict.text).toContain("conflict");
  expect(JSON.stringify(terminal.commands())).not.toContain("confidential");
});
