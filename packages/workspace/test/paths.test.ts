import { expect, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createWorkspaceFile,
  inspectNewFile,
  listWorkspaceDirectory,
  readWorkspaceFile,
  workspaceIdentity,
} from "../src/paths.ts";

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness paths ")));
  const root = join(home, "project");
  const outside = join(home, "other");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(outside);
  return {
    root,
    outside,
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("reads bounded UTF-8 bytes, distinguishes missing files and versions changes", () => {
  using fixtureDir = fixture();
  const { root } = fixtureDir;
  const path = join(root, "src/note");
  const identity = workspaceIdentity(root);
  expect(() => readWorkspaceFile(root, ".gitignore", 10)).toThrow(
    expect.objectContaining({ code: "ENOENT" }),
  );
  mkdirSync(join(root, ".gitignore"));
  expect(() => readWorkspaceFile(root, ".gitignore", 10)).toThrow("regular");
  writeFileSync(path, "🍎");
  const read = () => readWorkspaceFile(root, "src/note", 4);
  expect(read().text).toBe("🍎");
  expect(() => readWorkspaceFile(root, "src/note", 3)).toThrow();
  expect(() => readWorkspaceFile(root, "src/note", Number.NaN)).toThrow();
  const first = read();
  expect(read()).toEqual(first);
  writeFileSync(path, "🍊");
  expect(read().version).not.toBe(first.version);
  expect(workspaceIdentity(root)).toBe(identity);
  for (const bytes of [Buffer.from([0xff]), Buffer.from("a\0b")]) {
    writeFileSync(path, bytes);
    expect(read).toThrow();
  }
});

test("rejects traversal, ambiguous paths, links, directories and special files", () => {
  using fixtureDir = fixture();
  const { root, outside } = fixtureDir;
  writeFileSync(join(outside, "token"), "private");
  symlinkSync(outside, join(root, "escape"));
  symlinkSync("src", join(root, "alias"));
  symlinkSync(join(outside, "token"), join(root, "src/link"));
  symlinkSync("missing", join(root, "src/dangling"));
  linkSync(join(outside, "token"), join(root, "src/hard"));
  writeFileSync(join(root, "src/text"), "plain");
  const pipe = Bun.spawnSync(["mkfifo", join(root, "src/pipe")]);
  expect(pipe.exitCode).toBe(0);
  for (const path of [
    "",
    "/etc/passwd",
    "../other/token",
    "src/../src/text",
    "./src/text",
    "src//text",
    "src/",
    "src\\text",
    "C:/file",
    "src/text\0other",
    "escape/token",
    "alias/text",
    "src/link",
    "src/dangling",
    "src/hard",
    "src/pipe",
    "src",
  ]) {
    expect(() => readWorkspaceFile(root, path, 128)).toThrow();
    expect(() => inspectNewFile(root, path)).toThrow();
  }
  expect(() => workspaceIdentity(join(root, "alias"))).toThrow();
  expect(() => readWorkspaceFile(root, "SRC/TEXT", 128)).toThrow();
  expect(() => inspectNewFile(root, "SRC/new")).toThrow();
});

test("creation requires the same missing target and grants no access to other users", () => {
  using fixtureDir = fixture();
  const { root } = fixtureDir;
  const path = "src/new";
  const parent = inspectNewFile(root, path);
  expect(() => createWorkspaceFile(root, "src/other", "wrong", parent)).toThrow();
  expect(readdirSync(join(root, "src"))).toEqual([]);
  createWorkspaceFile(root, path, "new content", parent);
  expect(readFileSync(join(root, path), "utf8")).toBe("new content");
  expect(statSync(join(root, path)).mode & 0o777).toBe(0o600);
  expect(() => createWorkspaceFile(root, path, "overwrite", parent)).toThrow();
  expect(readFileSync(join(root, path), "utf8")).toBe("new content");
});

test("replacing the destination, parent or trusted root invalidates a pending create", () => {
  using fixtureDir = fixture();
  const { root, outside } = fixtureDir;
  const path = "src/new";
  const parent = inspectNewFile(root, path);
  const create = () => createWorkspaceFile(root, path, "new content", parent);
  symlinkSync(join(outside, "new"), join(root, path));
  expect(create).toThrow();
  renameSync(join(root, "src"), join(root, "old"));
  symlinkSync(outside, join(root, "src"));
  expect(create).toThrow();
  expect(readdirSync(outside)).toEqual([]);
  rmSync(join(root, "src"));
  mkdirSync(join(root, "src"));
  expect(create).toThrow();
  expect(readdirSync(join(root, "src"))).toEqual([]);
  const identity = workspaceIdentity(root);
  const approval = inspectNewFile(root, path);
  renameSync(root, join(outside, "old"));
  mkdirSync(root);
  renameSync(join(outside, "old/src"), join(root, "src"));
  expect(workspaceIdentity(root)).not.toBe(identity);
  expect(() => createWorkspaceFile(root, path, "changed", approval)).toThrow();
  expect(readdirSync(join(root, "src"))).toEqual([]);
});

test("a missing parent must not look like an absent ignore file", () => {
  using tree = fixture();
  expect(() => readWorkspaceFile(tree.root, "missing/.ignore", 10)).toThrow("directory");
  expect(() => inspectNewFile(tree.root, "missing/new")).toThrow("directory");
});

test("directory listings use bounded, sorted regular entries without following links", () => {
  using tree = fixture();
  const { root, outside } = tree;
  writeFileSync(join(root, "src/ż.ts"), "visible");
  writeFileSync(join(root, "src/a.ts"), "visible");
  writeFileSync(join(outside, "private"), "private");
  linkSync(join(outside, "private"), join(root, "src/hard"));
  symlinkSync(outside, join(root, "link"));
  symlinkSync(join(outside, "private"), join(root, "src/alias"));
  expect(listWorkspaceDirectory(root, ".", 10)).toEqual({
    entries: [{ name: "src", directory: true }],
    truncated: false,
  });
  expect(listWorkspaceDirectory(root, "src", 10)).toEqual({
    entries: [
      { name: "a.ts", directory: false },
      { name: "ż.ts", directory: false },
    ],
    truncated: false,
  });
  expect(listWorkspaceDirectory(root, "src", 1).truncated).toBe(true);
  expect(() => listWorkspaceDirectory(root, "src", 0)).toThrow();
  for (const path of ["link", "src/../", "src/", "/etc", "src/a.ts", "./src", ".."])
    expect(() => listWorkspaceDirectory(root, path, 10)).toThrow();
});

test("directory swaps during reads never expose files through a link", async () => {
  using tree = fixture();
  const { root, outside } = tree;
  writeFileSync(join(root, "src/note"), "public");
  writeFileSync(join(outside, "note"), "private");
  writeFileSync(join(outside, "hidden"), "private");
  const run = `
    import {renameSync,symlinkSync,unlinkSync} from "node:fs";
    for(let i = 0; i < 500; i++) {
      renameSync("src","original");
      symlinkSync("../other","src");
      if(!i) process.stdout.write("ready");
      unlinkSync("src");
      renameSync("original","src");
    }
  `;
  const swap = Bun.spawn([process.execPath, "-e", run], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 4000,
  });
  try {
    const ready = await swap.stdout.getReader().read();
    expect(ready.done).toBe(false);
    const observed = new Set<string>();
    const listed = new Set<string>();
    for (let i = 0; i < 250; i++) {
      try {
        for (const entry of listWorkspaceDirectory(root, "src", 8).entries) listed.add(entry.name);
      } catch {}
      try {
        observed.add(readWorkspaceFile(root, "src/note", 16).text);
      } catch {}
    }
    expect(await swap.exited).toBe(0);
    expect(await swap.stderr.text()).toBe("");
    expect([...observed].every((text) => text === "public")).toBe(true);
    expect([...listed].every((name) => name === "note")).toBe(true);
    expect(readWorkspaceFile(root, "src/note", 16).text).toBe("public");
  } finally {
    if (swap.exitCode === null) swap.kill();
    await swap.exited;
  }
});
