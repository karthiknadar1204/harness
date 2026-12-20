import { expect, test } from "bun:test";
import { historyListing, historySelection } from "../../src/commands/history-selection.ts";
import { exit, terminalFixture } from "./pty.ts";

test("share previews run offline and scripted uploads never enter command history", () => {
  using terminal = terminalFixture();
  function run(command: string) {
    return terminal.launch(terminal.repo, ["exec", "--trust-root", terminal.repo, command], null);
  }
  expect(run("Check this receipt\nAPI_KEY=secret-value\nSee /Users/name/project").code).toBe(3);
  expect(run("/share-history 1").code).toBe(1);
  expect(run("/share-history retry").text).toContain("interactive terminal");
  const result = terminal.interactive(
    terminal.repo,
    [],
    [
      { send: "/share-history list 1\r" },
      { expect: "Private history" },
      { expect: "1 · user" },
      { send: "/share-history show 1\r" },
      { expect: '1  "Check this receipt"' },
      { expect: "[REDACTED]" },
      { send: "/share-history show 0\r" },
      { expect: "Numbers start at 1" },
      { send: "/new\r" },
      { expect: "New conversation" },
      { send: "/share-history\r" },
      { expect: "No eligible messages" },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  expect(result.text).not.toContain("secret-value");
  expect(result.text).not.toContain("/Users/name/project");
  expect(terminal.commands().some((row) => row.input.startsWith("/share-history"))).toBe(false);
});

test("selection preserves conversation order, limits payloads and rejects ambiguous redaction", () => {
  const entries = Array.from({ length: 102 }, (_, index) => ({
    role: index % 2 ? ("assistant" as const) : ("user" as const),
    id: crypto.randomUUID(),
    text: `Message ${index + 1}\nprivate\nlast line`,
  }));
  const id = crypto.randomUUID();
  const select = (...args: string[]) => historySelection(entries, args, id);
  const selected = select("4,1-2", "--redact", "1:2,4:1,4:3");
  expect(selected.map(({ role, text }) => [role, text])).toEqual([
    ["user", "Message 1\n[REDACTED]\nlast line"],
    ["assistant", "Message 2\nprivate\nlast line"],
    ["assistant", "[REDACTED]\nprivate\n[REDACTED]"],
  ]);
  expect(selected[0]?.id).toBe(select("1")[0]?.id);
  expect(selected[0]?.id).not.toBe(entries[0]?.id);
  expect(selected[0]?.id).not.toBe(historySelection(entries, ["1"], crypto.randomUUID())[0]?.id);
  for (const args of [
    ["0"],
    ["1-2,2"],
    ["2-1"],
    ["1,"],
    ["1--3"],
    ["1", "--redact", "2:1"],
    ["1", "--redact", "1:4"],
    ["1", "--redact"],
    ["1", "--yes"],
    ["1-101"],
  ])
    expect(() => select(...args)).toThrow();
  expect(historyListing(entries, ["list", "11"])).toContain("102 · assistant");
});
