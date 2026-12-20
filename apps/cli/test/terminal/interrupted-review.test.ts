import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { exit, terminalFixture } from "./pty.ts";

test("SIGKILL during file approval preserves a review only in the original conversation", () => {
  using t = terminalFixture();
  const file = join(t.repo, "pending.txt");
  const stopped = t.interactive(
    t.repo,
    [],
    [
      { send: "Review the latest receipt.\r" },
      { expect: "Inference unavailable" },
      { send: "/mode code\r" },
      { expect: "Mode set to Code." },
      { send: "/create pending.txt private-draft\r" },
      { expect: "private-draft" },
      { expect: "Approve once · create" },
      { signal: "SIGKILL" },
    ],
  );
  expect(stopped.code).toBe(137);
  expect(existsSync(file)).toBe(false);
  const original = t.commands().find((run) => run.input === "/mode code")?.conversation_id;
  if (!original) throw new Error("Missing conversation before interruption.");

  const resumed = t.interactive(
    t.repo,
    ["resume", original],
    [
      { expect: "Interrupted approval" },
      { expect: "pending.txt" },
      { send: "/pending\r" },
      { expect: "Interrupted approval" },
      { expect: "No approval carried over" },
      { send: "/fork\r" },
      { expect: "Forked conversation" },
      { send: "/pending\r" },
      { expect: "No pending actions." },
      { send: "/export json fork.json\r" },
      { expect: "Preview · filtered transcript" },
      { expect: "Approve once · export" },
      { send: "y" },
      { expect: "Exported " },
      { send: `/open ${original}\r` },
      { expect: "Resumed conversation" },
      { expect: "Interrupted approval" },
      ...exit,
    ],
  );
  expect(resumed.code).toBe(0);
  expect(resumed.text).not.toContain("private-draft");
  expect(resumed.text).not.toContain("Approve once · create");
  expect(existsSync(file)).toBe(false);
  const reviewId = stripVTControlCharacters(resumed.text).match(/\/dismiss ([\da-f-]{36})/)?.[1];
  if (!reviewId) throw new Error("Missing interrupted review ID.");

  const text = readFileSync(join(t.state, "exports", "fork.json"), "utf8");
  const snapshot = JSON.parse(text);
  expect(snapshot.parentId).toBe(original);
  expect(snapshot.conversationId).not.toBe(original);
  expect(snapshot.entries).toMatchObject([{ role: "user", text: "Review the latest receipt." }]);
  for (const omitted of ["pending.txt", "private-draft", reviewId, "Interrupted approval"])
    expect(text).not.toContain(omitted);

  const dismissed = t.interactive(
    t.repo,
    ["resume", original],
    [
      { expect: `/dismiss ${reviewId}` },
      { send: `/dismiss ${reviewId}\r` },
      { expect: "Interrupted approval dismissed. No action taken." },
      { send: "/pending\r" },
      { expect: "No pending actions." },
      ...exit,
    ],
  );
  expect(dismissed.code).toBe(0);
  const reopened = t.interactive(
    t.repo,
    ["resume", original],
    [{ send: "/pending\r" }, { expect: "No pending actions." }, ...exit],
  );
  expect(reopened.code).toBe(0);
  expect(reopened.text).not.toContain("Interrupted approval");
  expect(existsSync(file)).toBe(false);
  expect(JSON.stringify(t.commands())).not.toContain("private-draft");
}, 20000);
