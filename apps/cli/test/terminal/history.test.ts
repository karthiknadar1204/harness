import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { exit, terminalFixture } from "./pty.ts";

function exec(t: ReturnType<typeof terminalFixture>, ...args: string[]) {
  return t.launch(t.repo, ["exec", "--trust-root", t.repo, ...args], null);
}

test("resume lists project conversations and opens the selected checkpoint and history pages", () => {
  using t = terminalFixture();
  expect(exec(t, "/mode plan").code).toBe(0);
  expect(exec(t, `Review the cart. ${"line ".repeat(410)}Final receipt.`).code).toBe(3);
  expect(exec(t, "/new").code).toBe(0);
  expect(exec(t, "Inspect delivery.").code).toBe(3);
  const hit = exec(t, "/search receipt");
  const [, original, entry] =
    hit.text.match(/([a-f\d-]{36}) · user · unavailable · (prompt-[a-f\d]{64})/) ?? [];
  if (!original || !entry)
    throw new Error("Expected a search result with conversation and entry IDs.");
  expect(exec(t, `/history ${entry}`).text).toContain("No matching entry");

  const result = t.interactive(
    t.nested,
    ["resume"],
    [
      { expect: "Project conversations" },
      { expect: "Inspect delivery." },
      { send: "/sessions\r" },
      { expect: original },
      { expect: "plan · unavailable" },
      { send: `/open ${original}\r` },
      { expect: `Resumed conversation ${original} · plan` },
      { send: "/status\r" },
      { expect: "Plan" },
      { send: "/history\r" },
      { expect: "Review the cart." },
      { send: `/history ${entry} 2\r` },
      { expect: "Page 2/2" },
      { expect: "Final receipt." },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  expect(exec(t, "/history").text).not.toContain("Inspect delivery.");
  expect(t.commands().find((run) => run.input === "/status")?.events[1]).toMatchObject({
    conversationId: original,
    mode: "plan",
  });
}, 15000);

test("resume rejects malformed IDs and conversations from other projects", () => {
  using t = terminalFixture();
  expect(t.launch(t.repo, ["resume", "invalid"], null).code).toBe(2);
  expect(exec(t, "Confidential receipt.").code).toBe(3);
  const id = t.commands()[0]?.conversation_id;
  if (!id) throw new Error("Missing conversation ID.");
  const other = join(t.home, "other");
  mkdirSync(other);
  const result = t.launch(
    other,
    ["resume", id],
    [{ expect: "Trust this directory" }, { send: "yes\r" }],
  );
  expect(result.code).toBe(1);
  expect(result.text).toContain("Conversation unavailable in this project");
  expect(result.text).not.toContain("Confidential receipt.");
});

test("a failed restore leaves the previous conversation active and allows deletion by ID", () => {
  using t = terminalFixture();
  expect(exec(t, "Original receipt").code).toBe(3);
  const original = t.commands()[0]?.conversation_id;
  if (!original) throw new Error("Missing conversation ID.");
  expect(exec(t, "/new").code).toBe(0);
  expect(exec(t, "Current invoice").code).toBe(3);
  const folder = join(t.state, "journals");
  const file = readdirSync(folder).find((entry) => entry.endsWith(".sqlite"));
  if (!file) throw new Error("Missing journal.");
  using journal = new Database(join(folder, file));
  journal.run("UPDATE command_runs SET input='corrupt' WHERE conversation_id=?", [original]);
  const result = t.interactive(
    t.repo,
    [],
    [
      { send: `/open ${original}\r` },
      { expect: "input has changed" },
      { send: "/history\r" },
      { expect: "Current invoice" },
      { send: `/delete ${original}\r` },
      { expect: "Title unavailable" },
      { expect: "Approve once · delete" },
      { send: "y" },
      { expect: "Deleted local conversation" },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  expect(exec(t, "/sessions").text).not.toContain(original);
});

test("deletion requires approval, clears search results and prevents replay", () => {
  using t = terminalFixture();
  const request = ["--request-id", "ticket:42", "Review the invoice."];
  expect(exec(t, ...request).code).toBe(3);
  const original = t.commands()[0]?.conversation_id;
  if (!original) throw new Error("Missing conversation ID.");
  expect(exec(t, "/delete").text).toContain("interactive terminal");
  const result = t.interactive(
    t.repo,
    [],
    [
      { send: `/delete ${original}\r` },
      { expect: "Approve once · delete" },
      { send: "n" },
      { expect: "Deletion cancelled." },
      { send: "/search invoice\r" },
      { expect: "Project history" },
      { expect: "Review the invoice." },
      { send: "/delete\r" },
      { expect: `Delete local conversation ${original}` },
      { expect: "Approve once · delete" },
      { send: "y" },
      { expect: "Deleted local conversation" },
      { send: "/history\r" },
      { expect: "No messages on this page." },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  const retry = exec(t, ...request);
  expect(retry.code).toBe(1);
  expect(retry.text).toContain("conversation was deleted");
  expect(exec(t, "/search invoice").text).toContain("No matching entries.");
  expect(exec(t, "/sessions").text).not.toContain(original);
  expect(JSON.stringify(t.commands())).not.toContain("invoice");
}, 15000);
