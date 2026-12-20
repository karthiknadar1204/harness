import { expect, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { workspaceIdentity } from "@repo/workspace";
import {
  collectSources,
  type Inspection,
  inspectionSchema,
  inspectWorkspace,
  sourceIsCurrent,
  verifyEvidence,
} from "../src/index.ts";

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-inspect-")));
  const root = join(home, "shop");
  mkdirSync(root);
  const workspace = {
    root,
    identity: workspaceIdentity(root),
    protectedRoots: [join(root, "account")],
  };
  function write(path: string, content: string) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  function git(...args: string[]) {
    const cmd = Bun.spawnSync(["git", ...args], {
      cwd: root,
      stdin: "ignore",
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull },
    });
    if (!cmd.success) throw new Error(cmd.stderr.toString());
  }
  return {
    root,
    home,
    workspace,
    write,
    git,
    inspect: (action: Inspection) => inspectWorkspace(workspace, action, AbortSignal.timeout(5000)),
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("the source catalog respects project boundaries, generated output and changed rules", async () => {
  using t = fixture();
  t.write(".gitignore", "ignored/\n");
  t.write("src/money.ts", "export const cents = 1;\npassword=hidden");
  t.write("src/cart.ts", "export const cart = [];");
  for (const path of [
    "dist/a.ts",
    "node_modules/b.ts",
    "private/c.ts",
    "ignored/d.ts",
    "account/e.ts",
    "src/AGENTS.md",
    "src/schema.generated.ts",
    "src/api.gen.ts",
    "src/__generated__/schema.ts",
    "generated/index.js",
    "src/.env",
    "vendor/source.ts",
    "other/.git/HEAD",
    "other/nested.ts",
  ])
    t.write(path, "hidden");
  t.write("src/output.ts", "// @generated\nexport const hidden = 2;");
  t.write("../outer.ts", "hidden");
  symlinkSync(join(t.home, "outer.ts"), join(t.root, "linked.ts"));
  const priority = ["ignored/d.ts", "other/nested.ts", "../outer.ts", "src/money.ts"];
  const { files, partial } = await collectSources(t.workspace, priority, AbortSignal.timeout(5000));
  expect(partial).toBe(false);
  expect(files.map((f) => f.path)).toEqual(["src/money.ts", "src/cart.ts"]);
  expect(JSON.stringify(files)).not.toContain("hidden");
  const [money, cart] = files;
  if (!money || !cart) throw new Error("Missing expected files");
  expect(sourceIsCurrent(t.workspace, money)).toBe(true);
  t.write("src/.ignore", "money.ts");
  t.write("src/cart.ts", "export const cart = [1];");
  expect(sourceIsCurrent(t.workspace, money)).toBe(false);
  expect(sourceIsCurrent(t.workspace, cart)).toBe(false);
  await expect(collectSources(t.workspace, priority, AbortSignal.abort())).rejects.toThrow();
});

test("inspection requests reject extra fields, writes, unsafe paths and invalid ranges", () => {
  for (const input of [
    { tool: "create", path: "x", text: "" },
    { tool: "run", command: "bun" },
    { tool: "git-status", args: ["add"] },
    { tool: "list", path: "../src" },
    { tool: "list", path: "/src" },
    { tool: "search", path: ".", query: "" },
    { tool: "search", path: ".", query: "a\nb" },
    { tool: "search", path: ".", query: "x".repeat(257) },
    { tool: "read", path: "src/a.ts", start: 0, end: 1 },
    { tool: "read", path: "src/a.ts", start: 2, end: 1 },
    { tool: "read", path: "src/a.ts", start: 1 },
  ])
    expect(inspectionSchema.safeParse(input).success).toBe(false);
});

test("a scan rejects changed visibility rules before publishing priority or discovered files", async () => {
  for (const [rule, pattern] of [
    [".git/info/exclude", "priority.ts"],
    [".gitignore", "priority.ts"],
    ["src/.ignore", "0.ts"],
    ["src/.git/HEAD", "ref: refs/heads/main"],
  ] as const) {
    using t = fixture();
    t.write("early/priority.ts", "export const priority = true;");
    t.write(".git/info/exclude", "");
    t.write(".gitignore", "");
    t.write("src/.ignore", "");
    for (let i = 0; i < 40; i++) t.write(`src/${i}.ts`, "export const file = true;");
    const pending = collectSources(t.workspace, ["early/priority.ts"], AbortSignal.timeout(5000));
    t.write(rule, pattern);
    await expect(pending).rejects.toThrow();
    const { files } = await collectSources(
      t.workspace,
      ["early/priority.ts"],
      AbortSignal.timeout(5000),
    );
    const paths = files.map((file) => file.path);
    if (rule === "src/.git/HEAD") expect(paths).toEqual(["early/priority.ts"]);
    else expect(paths).not.toContain(pattern === "0.ts" ? "src/0.ts" : "early/priority.ts");
  }
});

test("a scan detects replaced directories, protected storage moves and cancellation", async () => {
  using t = fixture();
  for (let i = 0; i < 40; i++) t.write(`src/${i}.ts`, "export const file = true;");
  t.write("other/app.ts", "export const app = true;");
  const storage = join(t.home, "storage");
  symlinkSync(join(t.root, "other"), storage);
  t.workspace.protectedRoots.push(storage);
  const collect = (signal: AbortSignal) => collectSources(t.workspace, ["src/1.ts"], signal);
  const first = collect(AbortSignal.timeout(5000));
  renameSync(join(t.root, "src"), join(t.home, "old"));
  t.write("src/1.ts", "export const file = false;");
  await expect(first).rejects.toThrow();
  rmSync(join(t.root, "src"), { recursive: true });
  renameSync(join(t.home, "old"), join(t.root, "src"));
  const second = collect(AbortSignal.timeout(5000));
  rmSync(storage);
  symlinkSync(join(t.root, "src"), storage);
  await expect(second).rejects.toThrow();
  expect((await collect(AbortSignal.timeout(5000))).files.map((file) => file.path)).toEqual([
    "other/app.ts",
  ]);
  rmSync(storage);
  const controller = new AbortController();
  const third = collect(controller.signal);
  controller.abort(new Error("Stopped"));
  await expect(third).rejects.toThrow("Stopped");
});

test("literal search returns just matching lines, always relative to the project", async () => {
  using t = fixture();
  t.write("src/money.ts", "export function formatCents(amount) {\n return amount / 100;\n}\n");
  t.write(
    "src/cart.ts",
    "import { formatCents } from './money.ts';\nformatCents(75);\nignored();\nformatCents(25);",
  );
  t.write("test/money.ts", "formatCents(99);");
  const action = { tool: "search", query: "formatCents(", path: "src" } as const;
  const found = await t.inspect(action);
  expect(found.text.split("\n")).toEqual([
    "src/cart.ts:2: formatCents(75);",
    "src/cart.ts:4: formatCents(25);",
    "src/money.ts:1: export function formatCents(amount) {",
  ]);
  expect(found.files.map(({ path, start, end }) => [path, start, end])).toEqual([
    ["src/cart.ts", 2, 2],
    ["src/cart.ts", 4, 4],
    ["src/money.ts", 1, 1],
  ]);
  expect(found.files.every((file) => verifyEvidence(t.workspace, file))).toBe(true);
  expect(await t.inspect(action)).toEqual(found);
  expect((await t.inspect({ ...action, path: "src/cart.ts" })).files).toEqual(
    found.files.slice(0, 2),
  );
  expect((await t.inspect({ ...action, query: "formatcents" })).files).toEqual([]);
  expect((await t.inspect({ ...action, path: "." })).files).toHaveLength(4);
});

test("read a line range after full-file redaction and invalidate citations on file or policy changes", async () => {
  using t = fixture();
  const path = "src/config.ts";
  t.write(path, "const token = `\r\nprivate-value\r\n`;\r\npublic();\r\n");
  const action = { tool: "read", path, start: 2, end: 8 } as const;
  const read = await t.inspect(action);
  expect(read.text).toBe(
    "src/config.ts:2: [REDACTED]\nsrc/config.ts:3: [REDACTED]\nsrc/config.ts:4: public();",
  );
  expect(read.truncated).toBe(false);
  const [file] = read.files;
  if (!file) throw new Error("Missing evidence.");
  expect(file).toMatchObject({ path, start: 2, end: 4 });
  expect(file.version).toMatch(/^[a-f0-9]{64}$/);
  expect(verifyEvidence(t.workspace, file)).toBe(true);
  expect(verifyEvidence(t.workspace, { ...file, end: 5 })).toBe(false);
  expect((await t.inspect({ tool: "search", path: ".", query: "private-value" })).files).toEqual(
    [],
  );
  t.write("src/.gitignore", "config.ts\n");
  expect(verifyEvidence(t.workspace, file)).toBe(false);
  await expect(t.inspect(action)).rejects.toThrow("denied");
  t.write("src/.gitignore", "");
  t.write(path, "a\nb\nc\nd\n");
  expect(verifyEvidence(t.workspace, file)).toBe(false);
  await expect(t.inspect({ ...action, start: 5 })).rejects.toThrow("denied");
});

test("list, search and direct reads exclude protected paths, logs, libraries and links", async () => {
  using t = fixture();
  t.write("src/allowed.ts", "visible");
  t.write(".gitignore", "excluded/\n");
  t.write("src/.ignore", "hidden.ts\n");
  const forbidden = [
    ".env",
    ".agents/sample.md",
    "skills/instructions.md",
    "old.log",
    "node_modules/pkg/lib.js",
    "src/hidden.ts",
    "account/login",
    "excluded/ignored",
    "private-key.txt",
  ];
  for (const path of forbidden) t.write(path, "private");
  t.write("../outside/sample", "private");
  symlinkSync("../outside", join(t.root, "escape"));
  symlinkSync("../outside/sample", join(t.root, "link"));
  linkSync(join(t.home, "outside/sample"), join(t.root, "hard"));
  expect((await t.inspect({ tool: "list", path: "." })).text).toBe("src/");
  expect((await t.inspect({ tool: "list", path: "src" })).text).toBe("src/allowed.ts");
  const search = { tool: "search", path: ".", query: "private" } as const;
  expect((await t.inspect(search)).text).toBe("No matches.");
  for (const path of [
    ...forbidden,
    "escape/sample",
    "link",
    "hard",
    "../outside/sample",
    "/etc/passwd",
  ]) {
    await expect(t.inspect({ tool: "read", path, start: 1, end: 2 })).rejects.toThrow("denied");
    await expect(t.inspect({ ...search, path })).rejects.toThrow("denied");
  }
  for (const path of ["escape", ".git", "account", "excluded", "skills", "node_modules"]) {
    await expect(t.inspect({ tool: "list", path })).rejects.toThrow("denied");
  }
});

test("bounded results cover only complete lines and expose the next range", async () => {
  using t = fixture();
  const path = "src/repeated.ts";
  t.write(path, `${"🍊".repeat(50)}\n`.repeat(250));
  const action = { tool: "read", path, start: 1, end: 250 } as const;
  const read = await t.inspect(action);
  const search = await t.inspect({ tool: "search", path: ".", query: "🍊" });
  for (let i = 0; i < 110; i++) t.write(`list/${i}-${"a".repeat(60)}`, "");
  for (const item of [read, search, await t.inspect({ tool: "list", path: "list" })]) {
    expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThanOrEqual(6000);
    expect(item.truncated).toBe(true);
    expect(item.next).toBeTruthy();
    expect(item.text.isWellFormed()).toBe(true);
  }
  const [file] = read.files;
  if (!file) throw new Error("Missing evidence.");
  expect(file.end).toBe(read.text.split("\n").length);
  expect(read.next).toContain(String(file.end + 1));
  const continued = await t.inspect({ ...action, start: file.end + 1 });
  expect(continued.files[0]?.start).toBe(file.end + 1);
  t.write(path, "x".repeat(20000));
  expect((await t.inspect(action)).files).toEqual([]);
  t.write(path, "x".repeat(65537));
  await expect(t.inspect(action)).rejects.toThrow("denied");
  t.write(path, "binary\0");
  await expect(t.inspect(action)).rejects.toThrow("denied");
});

test("Git summary and inspections preserve working files and index bytes", async () => {
  using t = fixture();
  const path = "src/money.ts";
  t.git("init", "-b", "main");
  t.write(path, "formatCents(10);\n");
  t.git("add", "--", path);
  t.git("-c", "user.name=Harness", "-c", "user.email=test@example.com", "commit", "-m", "shop");
  const index = join(t.root, ".git/index");
  const before = readFileSync(index);
  const action = { tool: "git-status" } as const;
  expect((await t.inspect(action)).text).toContain("Working tree clean");
  t.write(path, "formatCents(1000);\n");
  const after = await t.inspect(action);
  expect(after.text).toContain("Branch main");
  expect(after.text).toContain("Working tree modified");
  await t.inspect({ tool: "list", path: "." });
  await t.inspect({ tool: "read", path, start: 1, end: 5 });
  await t.inspect({ tool: "search", path: ".", query: "Cents" });
  expect(readFileSync(index)).toEqual(before);
  expect(readFileSync(join(t.root, path), "utf8")).toBe("formatCents(1000);\n");
});

test("workspace identity and cancellation are enforced on every inspection", async () => {
  using t = fixture();
  const action = { tool: "list", path: "." } as const;
  await expect(
    inspectWorkspace({ ...t.workspace, identity: "changed" }, action, AbortSignal.timeout(5000)),
  ).rejects.toThrow("denied");
  await expect(
    inspectWorkspace(t.workspace, action, AbortSignal.abort(new Error("Stopped"))),
  ).rejects.toThrow("Stopped");
});

test("listing and search respect directory allowlists and accept listed directory names", async () => {
  using t = fixture();
  t.write(".gitignore", "*\n!src/\n!src/public.ts\n");
  t.write("src/public.ts", "needle");
  t.write("src/hidden.ts", "needle");
  t.write("hidden/private.ts", "needle");
  const { text } = await t.inspect({ tool: "list", path: "." });
  expect(text).toBe("src/");
  expect((await t.inspect({ tool: "list", path: text })).text).toBe("src/public.ts");
  expect((await t.inspect({ tool: "search", path: text, query: "needle" })).text).toBe(
    "src/public.ts:1: needle",
  );
  await expect(t.inspect({ tool: "list", path: "src//" })).rejects.toThrow("denied");
  t.write(".gitignore", "_\n");
  expect((await t.inspect({ tool: "list", path: "." })).text).toBe("hidden/\nsrc/");
});

test("list and search exclude nested Git repositories and their descendants", async () => {
  using t = fixture();
  t.git("init", "-b", "main");
  t.write("src/child/lib/hidden.ts", "nestedContent();");
  t.write("src/public.ts", "visible();");
  t.git("-C", "src/child", "init", "-b", "main");
  expect((await t.inspect({ tool: "list", path: "src" })).text).toBe("src/public.ts");
  expect((await t.inspect({ tool: "search", path: "src", query: "nestedContent" })).files).toEqual(
    [],
  );
  for (const path of ["src/child", "src/child/lib"]) {
    await expect(t.inspect({ tool: "list", path })).rejects.toThrow("denied");
    await expect(t.inspect({ tool: "search", path, query: "nestedContent" })).rejects.toThrow(
      "denied",
    );
  }
  for (let i = 0; i < 20; i++) t.write(`src/${i}.ts`, "");
  const pending = t.inspect({ tool: "list", path: "src" });
  t.git("-C", "src", "init", "-b", "main");
  await expect(pending).rejects.toThrow("denied");
  expect((await t.inspect({ tool: "list", path: "." })).text).toBe("No visible entries.");
});
