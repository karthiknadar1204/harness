import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { exit, terminalFixture } from "./pty.ts";

type Terminal = ReturnType<typeof terminalFixture>;

function exec(t: Terminal, command: string) {
  return t.launch(t.repo, ["exec", "--trust-root", t.repo, command], null);
}

function interact(t: Terminal, actions: Parameters<Terminal["interactive"]>[2]) {
  const result = t.interactive(t.repo, [], [...actions, ...exit]);
  expect(result.code).toBe(0);
  return result.text;
}

const review = [{ expect: "Preview · filtered transcript" }, { expect: "Approve once · export" }];
const approve = [...review, { send: "y" }, { expect: "Exported " }];

test("export requires interactive approval, filters the preview and writes private files", () => {
  using t = terminalFixture();
  const dir = join(t.state, "exports");
  expect(exec(t, "Receipt issue\nAPI_KEY=never-print-this").code).toBe(3);
  expect(exec(t, "follow up").code).toBe(3);
  const denied = exec(t, "/export json unattended.json");
  expect(denied.code).toBe(1);
  expect(denied.text).toContain("interactive terminal");
  const preview = interact(t, [
    { send: "/export\r" },
    ...review,
    { expect: "Receipt issue" },
    { expect: "[REDACTED]" },
    { send: "n" },
    { expect: "Export denied." },
  ]);
  expect(preview).not.toContain("never-print-this");
  expect(existsSync(dir)).toBe(false);
  interact(t, [
    { send: "/export md notes\r" },
    ...approve,
    { send: "/export json full.json\r" },
    ...approve,
    { send: "/export jsonl excerpt.jsonl 2:2\r" },
    ...approve,
  ]);
  expect(readdirSync(dir).sort()).toEqual(["excerpt.jsonl", "full.json", "notes.md"]);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  for (const name of readdirSync(dir)) {
    expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, name), "utf8")).not.toContain("never-print-this");
    expect(existsSync(join(t.repo, name))).toBe(false);
  }
  expect(readFileSync(join(dir, "notes.md"), "utf8")).toContain("# Harness conversation");
  const json = JSON.parse(readFileSync(join(dir, "full.json"), "utf8"));
  expect(json.entries).toHaveLength(2);
  const line = JSON.parse(readFileSync(join(dir, "excerpt.jsonl"), "utf8"));
  expect(line).toMatchObject({
    conversationId: json.conversationId,
    sequence: 2,
    text: "follow up",
  });
}, 15000);

test("export rejects traversal, symlinks, overwrites and stale approval", () => {
  using t = terminalFixture();
  const dir = join(t.state, "exports");
  const existing = join(t.home, "existing.md");
  writeFileSync(existing, "untouched");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "notes.md"), "original");
  symlinkSync(existing, join(dir, "alias.md"));
  interact(t, [
    { send: "/export md ../escape.md\r" },
    { expect: "Choose a plain filename" },
    { send: "/export md notes.md\r" },
    { expect: "File already exists." },
    { send: "/export md alias.md\r" },
    { expect: "File already exists." },
    { send: "/export md stale.md\r" },
    ...review,
    { exec: "/mode plan" },
    { send: "y" },
    { expect: "Conversation changed" },
  ]);
  expect(readFileSync(existing, "utf8")).toBe("untouched");
  expect(readFileSync(join(dir, "notes.md"), "utf8")).toBe("original");
  expect(existsSync(join(t.state, "escape.md"))).toBe(false);
  expect(existsSync(join(dir, "stale.md"))).toBe(false);
  rmSync(dir, { recursive: true });
  symlinkSync(t.repo, dir);
  interact(t, [
    { send: "/export md leak.md\r" },
    { expect: "The exports directory must be private" },
  ]);
  expect(existsSync(join(t.repo, "leak.md"))).toBe(false);
}, 15000);
