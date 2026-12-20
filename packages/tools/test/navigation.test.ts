import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspectionFormats } from "@repo/contracts/generations";
import { workspaceIdentity } from "@repo/workspace";
import {
  collectSources,
  type Inspection,
  inspectionSchema,
  inspectWorkspace,
  projectDiagnostics,
} from "../src/index.ts";

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-navigation-")));
  const root = join(home, "repo");
  mkdirSync(root);
  const workspace = {
    root,
    identity: workspaceIdentity(root),
    protectedRoots: [join(root, "state")],
  };
  function write(path: string, text: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return {
    root,
    workspace,
    write,
    inspect: (action: Inspection) =>
      inspectWorkspace(workspace, action, AbortSignal.timeout(10000)),
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

const def = { tool: "definition", path: "use.ts", line: 2, column: 1 } as const;
const refs = { tool: "references", path: "lib/value.ts", line: 1, column: 17 } as const;
const diag = { tool: "diagnostics", path: "use.ts" } as const;
const declaration = "export function amount(n:number) { return n + 1; }";
const client = 'import { amount as run } from "./lib/value";\nrun("sensitive value");';

test("declared workspace exports resolve aliases, follow manifest edits and ignore private targets", async () => {
  using t = fixture();
  t.write("package.json", JSON.stringify({ workspaces: ["packages/*"] }));
  t.write("packages/totals/src/base.ts", declaration);
  t.write("packages/totals/src/other.ts", `\n${declaration}`);
  t.write("packages/totals/private/hidden.ts", declaration);
  const manifest = (path: string) =>
    t.write(
      "packages/totals/package.json",
      JSON.stringify({ name: "@shop/totals", exports: { ".": path, "./base": "./src/base.ts" } }),
    );
  manifest("./src/base.ts");
  t.write("use.ts", client.replace("./lib/value", "@shop/totals"));
  t.write("other.ts", client.replace("./lib/value", "@shop/totals/base"));
  const first = await t.inspect(def);
  expect(first.text).toContain("TypeScript definition");
  expect(first.text).toContain("packages/totals/src/base.ts:1:17");
  const found = await t.inspect({ ...refs, path: "packages/totals/src/base.ts" });
  expect(found.text).toContain("use.ts:2:1");
  expect(found.text).toContain("other.ts:2:1");
  expect((await t.inspect(diag)).text).toContain("TS2345");
  manifest("./src/other.ts");
  expect((await t.inspect(def)).text).toContain("packages/totals/src/other.ts:2:17");
  manifest("./private/hidden.ts");
  const hidden = await t.inspect(def);
  expect(hidden.text).toContain("Exact search fallback");
  expect(hidden.text).not.toContain("hidden");
  manifest("./src/base.ts");
  t.write("package.json", "{}");
  expect((await t.inspect(def)).text).toContain("Exact search fallback");
}, 15000);

test("local and managed navigation accept bounded coordinates and reject unknown fields", () => {
  const inspect = (action: unknown) =>
    inspectionFormats.inspect.safeParse({ result: { actions: [action] } }).success;
  for (const action of [def, refs, diag]) {
    expect(inspectionSchema.safeParse(action).success).toBe(true);
    expect(inspect(action)).toBe(true);
  }
  for (const action of [
    { ...def, line: 0 },
    { ...refs, column: 65537 },
    { ...diag, line: 2 },
    { ...def, path: undefined },
    { ...refs, command: "run" },
  ]) {
    expect(inspectionSchema.safeParse(action).success).toBe(false);
    expect(inspect(action)).toBe(false);
  }
});

test("language navigation supplies candidate locations only, with fresh diagnostics after editing", async () => {
  using t = fixture();
  t.write(def.path, client);
  t.write(refs.path, declaration);
  t.write("other.ts", "function unrelated(amount:number){return amount;}");
  const target = await t.inspect(def);
  const usages = await t.inspect(refs);
  const diagnostics = await t.inspect(diag);
  expect(target.text).toContain("lib/value.ts:1:17");
  expect(usages.text).toContain("use.ts:2:1");
  expect(diagnostics.text).toContain("use.ts:2:5 TS2345");
  for (const output of [target, usages, diagnostics]) {
    expect(output.files).toEqual([]);
    expect(output.text).toContain("Read the source");
    expect(output.text).not.toMatch(/other\.ts|sensitive value|return n/);
    expect(output.truncated).toBe(false);
  }
  const signal = AbortSignal.timeout(5000);
  const { files } = await collectSources(t.workspace, [], signal);
  expect(await projectDiagnostics(files, def.path, signal)).toMatchObject([
    { path: def.path, code: 2345 },
  ]);
  t.write(refs.path, `\n${declaration.replace("number", "string")}`);
  expect((await t.inspect(def)).text).toContain("lib/value.ts:2:17");
  expect((await t.inspect(diag)).text).toContain("No supported diagnostics");
});

test("fallback finds whole identifiers in permitted files and excludes secrets and ignored paths", async () => {
  using t = fixture();
  const path = "fees.py";
  t.write(path, "def amount(value):\n    return value\n");
  t.write("caller.py", 'amount(13)\namountChanged(42)\npassword = "amount"');
  t.write(".ignore", "ignored.py\n");
  for (const name of ["ignored.py", "private/answer.py", "state/file.py", "../outside.py"])
    t.write(name, "amount(50)");
  symlinkSync(join(t.root, "..", "outside.py"), join(t.root, "link.py"));
  const action = { tool: "references", path, line: 1, column: 5 } as const;
  const result = await t.inspect(action);
  expect(result.text).toContain("Exact search fallback");
  expect(result.text.split("\n").slice(1)).toEqual(["fees.py:1:5", "caller.py:1:1"]);
  expect(result.files).toEqual([]);
  expect((await t.inspect({ tool: "diagnostics", path })).text).toContain("unavailable");
  expect((await t.inspect({ ...action, line: 99 })).text).toContain("No identifier");
  for (const name of ["ignored.py", "state/file.py", "link.py", "private/answer.py"])
    await expect(t.inspect({ ...action, path: name })).rejects.toThrow("denied");
  t.write("use.ts", "externalValue(10)");
  t.write("provider.py", "externalValue = 10");
  const unsupported = await t.inspect({ ...def, line: 1 });
  expect(unsupported.text).toContain("Exact search fallback");
  expect(unsupported.text).toContain("provider.py:1:1");
});

test("large project queries prioritize imports and callers and report partial coverage", async () => {
  using t = fixture();
  for (let i = 0; i < 270; i++) t.write(`dummy-${i}.ts`, `export const index = ${i};`);
  t.write(refs.path, declaration);
  t.write("src/index.ts", 'export { amount as total } from "../lib/value";');
  t.write("src/z-client.ts", 'import { total as run } from "./index";\nrun(2);');
  const first = await t.inspect({ ...def, path: "src/z-client.ts" });
  const second = await t.inspect(refs);
  expect(first.text).toContain("TypeScript definition");
  expect(first.text).toContain("lib/value.ts:1:17");
  expect(second.text).toContain("src/z-client.ts:2:1");
  for (const result of [first, second]) {
    expect(result.truncated).toBe(true);
    expect(result.text).toContain("partial scope");
    expect(result.text).toContain("256 of 273");
  }
}, 15000);

test("location output stays within the inspection budget and reports omitted results", async () => {
  using t = fixture();
  const path = `${"example".repeat(20)}.py`;
  t.write(path, "amount(13)\n".repeat(200));
  const matches = await t.inspect({ tool: "references", path, line: 1, column: 1 });
  expect(matches.text).toContain(`${path}:1:1`);
  expect(matches.truncated).toBe(true);
  expect(matches.next).toContain("Partial");
  expect(Buffer.byteLength(JSON.stringify(matches))).toBeLessThan(6000);
  expect(matches.files).toEqual([]);
});

test("stale navigation results are rejected before publication", async () => {
  using t = fixture();
  t.write(def.path, client);
  t.write(refs.path, declaration);
  const pending = t.inspect(def);
  t.write(refs.path, `\n${declaration}`);
  await expect(pending).rejects.toThrow("denied");
  expect((await t.inspect(def)).text).toContain("lib/value.ts:2:17");
});
