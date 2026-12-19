import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceIdentity } from "@repo/workspace";
import { fileDiff } from "../src/diff.ts";
import { preparePatch, validateEdits } from "../src/patch.ts";
import { readRange } from "../src/read.ts";

const path = "sample.ts";

function checkout(source: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-patch-")));
  const workspace = { root, identity: workspaceIdentity(root), protectedRoots: [] };
  const file = join(root, path);
  writeFileSync(file, source);
  return {
    file,
    workspace,
    prepare(before: string, after: string) {
      return preparePatch(workspace, [{ path, before, after }], null);
    },
    [Symbol.dispose]() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("an exact patch groups replacements against the original file and preserves CRLF and literal replacement text", () => {
  const source = "one\r\ntwo\r\nthree\r\n";
  using project = checkout(source);
  const edits = [
    { path, before: "three", after: "$& $1 $$" },
    { path, before: "one\ntwo", after: "three\nfour" },
  ];
  const { files } = readRange(project.workspace, { tool: "read", path, start: 1, end: 3 });
  validateEdits(project.workspace, edits, files);
  const patch = preparePatch(project.workspace, edits, files);
  expect(patch).toHaveLength(1);
  const [file] = patch;
  if (!file) throw new Error("Missing patch.");
  expect(file.before).toBe(source);
  expect(file.after).toBe("three\r\nfour\r\n$& $1 $$\r\n");
  expect(fileDiff(file)).toContain("+$& $1 $$\\r");
  expect(readFileSync(project.file, "utf8")).toBe(source);
});

test("model changes require the entire match to be within a current read", () => {
  using project = checkout("first\nsecond\nthird\n");
  const edits = [{ path, before: "first\nsecond", after: "changed" }];
  const read = (end: number) =>
    readRange(project.workspace, { tool: "read", path, start: 1, end }).files;
  expect(() => validateEdits(project.workspace, edits, read(1))).toThrow("outside");
  const evidence = read(2);
  validateEdits(project.workspace, edits, evidence);
  writeFileSync(project.file, "first\nsecond\nexternal\n");
  expect(() => preparePatch(project.workspace, edits, evidence)).toThrow("outside");
});

test("ambiguous, missing, overlapping and equivalent replacements fail before writing", () => {
  using project = checkout("aaa unique\r\n");
  expect(() => project.prepare("aa", "a")).toThrow("Ambiguous");
  expect(() => project.prepare("other", "x")).toThrow("not found");
  expect(() => project.prepare("unique\n", "unique\r\n")).toThrow("unchanged");
  expect(() =>
    preparePatch(
      project.workspace,
      [
        { path, before: "uni", after: "a" },
        { path, before: "nique", after: "b" },
      ],
      null,
    ),
  ).toThrow("overlap");
  expect(readFileSync(project.file, "utf8")).toBe("aaa unique\r\n");
});

test("edits reject protected paths, secrets, terminal controls, oversized output and read-only files", () => {
  using project = checkout("plain");
  const secret = "password = 'example'";
  for (const after of [secret, "\x1b[2J", "\u202ehello"])
    expect(() => project.prepare("plain", after)).toThrow("Denied");
  for (const name of [".env", "node_modules/demo.ts", "../other.ts"]) {
    expect(() =>
      preparePatch(project.workspace, [{ path: name, before: "plain", after: "other" }], null),
    ).toThrow("Denied");
  }
  writeFileSync(project.file, `${secret}\nplain`);
  expect(() => project.prepare("plain", "other")).toThrow("Denied");
  writeFileSync(project.file, `plain${"a".repeat(65531)}`);
  expect(() => project.prepare("plain", "longer")).toThrow("Denied");
  writeFileSync(project.file, "plain");
  chmodSync(project.file, 0o400);
  expect(() => project.prepare("plain", "other")).toThrow("Denied");
});
