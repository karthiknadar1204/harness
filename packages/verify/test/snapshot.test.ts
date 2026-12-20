import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readEdit } from "@repo/session";
import { type EditRequest, startEdit } from "@repo/tools";
import { prepareCopies } from "../src/baseline.ts";
import { codeSession } from "./checkout.ts";

const path = "src/value.ts";
const selected = "test/check.test.ts";
const check =
  'import {test} from "bun:test"; import {value} from "../src/index"; test("result",()=>{if(value!==2) throw Error()});';

async function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-snapshot-")));
  const root = join(home, "project");
  function write(file: string, text: string) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  function git(...args: string[]) {
    const command = Bun.spawnSync(["git", ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
    });
    if (!command.success) throw new Error(command.stderr.toString());
  }
  write(path, "export const value = 1;");
  write("src/index.ts", 'export {value} from "./value";');
  write(selected, check);
  git("init", "-q");
  git("add", ".");
  const context = await codeSession(root, join(home, "state"));
  function apply(request: EditRequest) {
    const pending = startEdit(context, request);
    if (pending.kind !== "review") throw new Error(pending.message);
    const result = pending.respond("approve");
    if (!/Applied|Undone/.test(result.message)) throw new Error(result.message);
    const turn = readEdit(context.db, context.state.conversationId, null, "turn");
    if (!turn) throw new Error("Missing edit");
    return turn;
  }
  const edit = (before: string, after: string) =>
    apply({ kind: "patch", edits: [{ path, before, after }] });
  return {
    root,
    write,
    git,
    apply,
    edit,
    workspace: context.workspace,
    [Symbol.dispose]() {
      context.db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("verification reconstructs the first preimage over real successive repairs and freezes test changes", async () => {
  using t = await fixture();
  const first = t.apply({
    kind: "patch",
    edits: [
      { path, before: "1", after: "99" },
      { path: selected, before: "value!==2", after: "false" },
    ],
  });
  const second = t.edit("99", "2");
  const result = prepareCopies(t.workspace, [first, second], null, []);
  expect(result.skipped).toEqual([]);
  expect(result.tests).toEqual([selected]);
  expect(result.baseline).toContainEqual({ path, text: "export const value = 1;" });
  expect(result.candidate).toContainEqual({ path, text: "export const value = 2;" });
  for (const files of [result.baseline, result.candidate]) {
    expect(files).toContainEqual({ path: selected, text: check });
    expect(files).toContainEqual({ path: "src/index.ts", text: 'export {value} from "./value";' });
  }
  expect(() => prepareCopies(t.workspace, [second, first], null, [])).toThrow("continuous");
  const undone = t.apply({ kind: "undo", id: second.action.id, path: null });
  expect(() => prepareCopies(t.workspace, [undone], null, [])).toThrow("complete");
}, 15000);

test("Bun import precedence keeps shadowed edits outside the verification graph", async () => {
  using t = await fixture();
  t.write("src/value.tsx", "export const value = 9;");
  const turn = t.edit("1", "2");
  const actual = Bun.resolveSync("./value", join(t.root, "src"));
  expect(actual).toBe(join(t.root, "src/value.tsx"));
  const run = Bun.spawnSync([process.execPath, "test", `./${selected}`], {
    cwd: t.root,
    env: { NO_COLOR: "1" },
  });
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toContain("(fail) result");
  const result = prepareCopies(t.workspace, [turn], selected, []);
  expect(result.tests).toEqual([selected]);
  for (const files of [result.baseline, result.candidate]) {
    expect(files.map((file) => join(t.root, file.path))).toContain(actual);
    expect(files.map((file) => file.path)).not.toContain(path);
  }
  expect(result.skipped.join(" ")).toContain("outside");
}, 15000);

test("Bun import resolution matches directory indexes, JS aliases, and explicit files", async () => {
  using t = await fixture();
  const turn = t.edit("1", "2");
  const imports = [
    ["dir", "dir/index.ts", "dir/index.tsx"],
    ["route/", "route.ts", "route/index.tsx"],
    ["value.js", "value.tsx", "value.ts"],
    ["alias.js", "alias.mts", "alias.tsx"],
    ["view.jsx", "view.tsx"],
    ["exact.js", "exact.ts", "exact.js"],
    ["entry.mjs", "entry.mts"],
    ["nested.js", "nested.ts", "nested.js.ts"],
    ["data", "data.json"],
  ] as const;
  for (const [, ...files] of imports) {
    for (const file of files) {
      if (`src/${file}` !== path)
        t.write(`src/${file}`, file.endsWith(".json") ? "{}" : "export {};");
    }
  }
  for (const [specifier] of imports) {
    const request = `../src/${specifier}`;
    t.write(selected, `import "${request}";`);
    const actual = Bun.resolveSync(request, join(t.root, "test"));
    const result = prepareCopies(t.workspace, [turn], selected, []);
    for (const files of [result.baseline, result.candidate])
      expect(files.map((file) => join(t.root, file.path))).toEqual([
        join(t.root, selected),
        actual,
      ]);
  }
}, 15000);

test("Bun import probes for missing extensions leave room for 32 actual files", async () => {
  using t = await fixture();
  const turn = t.edit("1", "2");
  const imports = Array.from({ length: 30 }, (_, index) => `part${index}.ts`);
  for (const file of imports) t.write(`src/${file}`, "export {};");
  t.write(selected, [...imports, "value"].map((file) => `import "../src/${file}";`).join("\n"));
  const result = prepareCopies(t.workspace, [turn], selected, []);
  expect(result.skipped).toEqual([]);
  expect(result.candidate).toHaveLength(32);
  expect(result.candidate).toContainEqual({ path, text: "export const value = 2;" });
}, 15000);

test("Bun imports with unsupported shadowing files never substitute a different source", async () => {
  using t = await fixture();
  const turn = t.edit("1", "2");
  t.write("src/value", "export const value = 9;");
  t.write("src/pkg/package.json", '{"main":"entry.ts"}');
  t.write("src/pkg/entry.ts", "export const value = 9;");
  t.write("src/pkg/index.ts", 'export {value} from "../value.ts";');
  t.write("src/common.cts", 'export {value} from "./value.ts";');
  const directory = join(t.root, "test");
  expect(Bun.resolveSync("../src/value", directory)).toBe(join(t.root, "src/value"));
  expect(Bun.resolveSync("../src/pkg", directory)).toBe(join(t.root, "src/pkg/entry.ts"));
  expect(() => Bun.resolveSync("../src/common.cjs", directory)).toThrow();
  for (const name of ["value", "pkg", "common.cjs"]) {
    t.write(selected, `import "../src/${name}";`);
    const result = prepareCopies(t.workspace, [turn], selected, []);
    expect(result.tests).toEqual([]);
    expect(result.baseline).toEqual([]);
    expect(result.candidate).toEqual([]);
  }
}, 15000);

test("workspace and index stamps change on unrelated edits, staging, and dependency revisions", async () => {
  using t = await fixture();
  t.write("notes.txt", "draft");
  t.write("obsolete/deleted.txt", "old");
  t.git("add", "obsolete");
  rmSync(join(t.root, "obsolete"), { recursive: true });
  const turn = t.edit("1", "2");
  const copy = () => prepareCopies(t.workspace, [turn], "./test/check.test.ts", []);
  const index = readFileSync(join(t.root, ".git/index"));
  const original = copy();
  expect(copy().stamp).toBe(original.stamp);
  expect(readFileSync(join(t.root, ".git/index"))).toEqual(index);
  expect(original.candidate.some((file) => file.path === "notes.txt")).toBe(false);
  t.write("notes.txt", "other");
  const dirty = copy().stamp;
  expect(dirty).not.toBe(original.stamp);
  t.git("add", "notes.txt");
  const staged = copy().stamp;
  expect(staged).not.toBe(dirty);
  t.write("src/index.ts", 'export {value} from "./value.ts";');
  expect(copy().stamp).not.toBe(staged);
  t.write(path, "external edit");
  expect(copy).toThrow("applied files changed");
}, 15000);

test("private imports, path escapes, dependencies needing installs and unsafe independent tests fail closed", async () => {
  using t = await fixture();
  const turn = t.edit("1", "2");
  t.write("src/plain.ts", "password = 'do-not-copy'");
  symlinkSync("value.ts", join(t.root, "src/link.ts"));
  for (const specifier of [
    "../src/plain.ts",
    "../../outside.ts",
    "../src/link.ts",
    "unavailable-package",
    "../missing.js",
  ]) {
    t.write(selected, `import ${JSON.stringify(specifier)};`);
    const result = prepareCopies(t.workspace, [turn], null, []);
    expect(result.tests).toEqual([]);
    expect(result.baseline).toEqual([]);
    expect(result.candidate).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("do-not-copy");
  }
  expect(() => prepareCopies(t.workspace, [turn], "../outside.test.ts", [])).toThrow(
    "project-relative",
  );
  expect(() => prepareCopies(t.workspace, [turn], null, [{ path: selected, text: check }])).toThrow(
    "new path",
  );
  expect(() =>
    prepareCopies(t.workspace, [turn], null, [{ path: "../outside.test.ts", text: check }]),
  ).toThrow("valid test");
}, 15000);

test("independent tests take priority, with six checks at most and uncovered changes flagged", async () => {
  using t = await fixture();
  const turn = t.edit("1", "2");
  const testText = 'import { test } from "node:test"; test("unrelated",()=>{});';
  for (let i = 0; i < 7; i++) t.write(`test/unrelated${i}.spec.js`, testText);
  const independent = { path: "test/private.test.ts", text: check };
  const result = prepareCopies(t.workspace, [turn], null, [independent]);
  expect(result.tests).toHaveLength(6);
  expect(result.tests[0]).toBe(independent.path);
  expect(result.skipped.join(" ")).toContain("six");
  expect(
    prepareCopies(t.workspace, [turn], "test/unrelated0.spec.js", []).skipped.join(" "),
  ).toContain("outside");
}, 15000);
test("large repositories verify matching tests in the edited package before unrelated imports", async () => {
  using t = await fixture();
  const source = "packages/agent/src/modes/plan.ts";
  const local = "packages/agent/test/plan.test.ts";
  t.write(source, "export const value = 1;");
  t.write(local, check.replace("../src/index", "../src/modes/plan"));
  t.write("packages/other/test/plan.test.ts", 'import "missing";');
  for (let i = 0; i < 40; i++) t.write(`test/early${i}.test.ts`, 'import "missing";');
  const turn = t.apply({ kind: "patch", edits: [{ path: source, before: "1", after: "2" }] });
  const result = prepareCopies(t.workspace, [turn], null, []);
  expect(result.tests).toEqual([local]);
  expect(result.focused).toBe(true);
  expect(result.skipped).toEqual([]);
  expect(result.candidate.map((file) => file.path)).toEqual([local, source]);
  expect(prepareCopies(t.workspace, [turn], selected, []).tests).toEqual([selected]);
  const second = t.edit("1", "2");
  const combined = prepareCopies(t.workspace, [turn, second], null, []);
  expect(combined.tests).toEqual([local, selected]);
  expect(combined.focused).toBe(false);
  expect(combined.skipped.join(" ")).toContain("32 files");
}, 15000);

test("a matching filename does not hide other checks or replace import coverage", async () => {
  using t = await fixture();
  const turn = t.edit("1", "2");
  const match = "src/value.test.ts";
  t.write(match, 'import "./value";');
  const small = prepareCopies(t.workspace, [turn], null, []);
  expect(small.focused).toBe(false);
  expect(small.tests.sort()).toEqual([match, selected]);
  t.write(match, "export {};");
  t.write(selected, "export {};");
  for (let i = 0; i < 8; i++) t.write(`test/unrelated${i}.spec.ts`, "export {};");
  const uncovered = prepareCopies(t.workspace, [turn], null, []);
  expect(uncovered.focused).toBe(false);
  expect(uncovered.skipped.join(" ")).toContain("outside");
}, 15000);

const numberPackage = {
  name: "is-number",
  version: "7.0.0",
  integrity:
    "sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==",
};
const project = { name: "fixture", dependencies: { "is-number": "^7.0.0" } };

function lock(record: unknown[]) {
  return `{
    "lockfileVersion":1,
    "workspaces":{"":${JSON.stringify(project)},},
    "packages":{"is-number":${JSON.stringify(record)},},
  }`;
}

test("only unchanged Bun manifest and lockfile pairs can request a bounded public dependency", async () => {
  using t = await fixture();
  const { integrity } = numberPackage;
  const pinned = ["is-number@7.0.0", "", {}, integrity];
  t.write("package.json", JSON.stringify(project));
  t.write("bun.lock", lock(pinned));
  t.write(selected, `import isNumber from "is-number"; ${check}`);
  const turn = t.edit("1", "2");
  const copy = () => prepareCopies(t.workspace, [turn], null, []);
  const original = copy();
  expect(original.packages).toEqual([numberPackage]);
  expect(original.skipped).toEqual([]);
  expect(original.candidate.map((file) => file.path)).not.toContain("bun.lock");
  expect(original.baseline.map((file) => file.path)).not.toContain("package.json");
  t.write("bun.lock", `${lock(pinned)}\n`);
  expect(copy().stamp).not.toBe(original.stamp);
  for (const record of [
    ["is-number@7.0.0", "https://untrusted.invalid/", {}, integrity],
    ["is-number@8.0.0", "", {}, integrity],
    ["another@7.0.0", "", {}, integrity],
    ["is-number@7.0.0", "", {}, "sha512-invalid"],
    ["is-number@7.0.0", "", { dependencies: { other: "*" } }, integrity],
    ["is-number@7.0.0", "", { scripts: { install: "ignored" } }, integrity],
  ]) {
    t.write("bun.lock", lock(record));
    const rejected = copy();
    expect(rejected.tests).toEqual([]);
    expect(rejected.packages).toEqual([]);
  }
  t.write("bun.lock", lock(pinned));
  t.write("package.json", JSON.stringify({ dependencies: { "is-number": "7.0.0" } }));
  expect(copy().tests).toEqual([]);
  t.write("package.json", JSON.stringify(project));
  const edit = t.apply({
    kind: "patch",
    edits: [{ path: "package.json", before: "fixture", after: "changed" }],
  });
  const blocked = prepareCopies(t.workspace, [turn, edit], null, []);
  expect(blocked.tests).toEqual([]);
  expect(blocked.packages).toEqual([]);
  expect(blocked.skipped.join(" ")).toContain("Installation disabled");
}, 15000);
