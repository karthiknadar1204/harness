import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEdit, readLog } from "@repo/session";
import { startEdit } from "@repo/tools";
import { create } from "tar";
import { prepareVerification } from "../src/index.ts";
import { install, packageSchema, verifiedFiles } from "../src/install.ts";
import { codeSession } from "./checkout.ts";

const number = {
  name: "is-number",
  version: "7.0.0",
  integrity:
    "sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==",
};

function archive(manifest: Record<string, unknown>, code: string, extras: string[]) {
  const cwd = mkdtempSync(join(tmpdir(), "harness-package-"));
  try {
    const descriptor = { name: "@scope/checked", version: "1.0.0", main: "index.js" };
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ ...descriptor, ...manifest }));
    writeFileSync(join(cwd, "index.js"), code);
    for (const name of extras) {
      if (name === "link.js") symlinkSync("index.js", join(cwd, name));
      else writeFileSync(join(cwd, name), "");
    }
    const packed = create({ cwd, sync: true, portable: true, prefix: "package", gzip: true }, [
      "package.json",
      "index.js",
      ...extras,
    ]).read();
    if (!packed) throw new Error("No archive.");
    const integrity = `sha512-${createHash("sha512").update(packed).digest("base64")}`;
    const pin = { name: descriptor.name, version: descriptor.version, integrity };
    return { packed, pin };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("registry inputs are constrained before any request", async () => {
  for (const name of [
    "../package",
    "/name",
    "foo%2fbar",
    "a?x=1",
    "@org/a/other",
    "node_modules",
    "x#y",
    "é",
  ]) {
    expect(packageSchema.safeParse({ ...number, name }).success).toBe(false);
  }
  for (const version of ["1", "^7.0.0", "1.2.3/../../", "01.2.3", "latest"])
    expect(packageSchema.safeParse({ ...number, version }).success).toBe(false);
  const signal = AbortSignal.abort();
  await expect(install([number, number], signal)).rejects.toThrow("unique");
  await expect(install([number, { ...number, name: "bad/name" }], signal)).rejects.toThrow(
    "unique",
  );
  await expect(install([number], signal)).rejects.toThrow();
});

test("scoped data-only packages preserve local JavaScript files and discard non-runtime metadata", () => {
  const { packed, pin } = archive({ scripts: { test: "unused" } }, "require('./value.js');", [
    "value.js",
    "README.md",
  ]);
  const files = verifiedFiles(pin, packed);
  expect(files.map((file) => file.path)).toEqual([
    "node_modules/@scope/checked/package.json",
    "node_modules/@scope/checked/index.js",
    "node_modules/@scope/checked/value.js",
  ]);
  expect(files[0]?.text).toBe(
    JSON.stringify({ name: "@scope/checked", version: "1.0.0", main: "index.js" }),
  );
  expect(() => verifiedFiles({ ...pin, integrity: number.integrity }, packed)).toThrow("integrity");
});

test("integrity alone cannot authorize hooks, dependencies, links or oversized archives", () => {
  for (const { packed, pin } of [
    archive({ scripts: { postinstall: "unused" } }, "", []),
    archive({ dependencies: { "is-number": "7.0.0" } }, "", []),
    archive({ name: "wrong" }, "", []),
    archive({ main: "../outside.js" }, "", []),
    archive({}, "require('unlisted')", []),
    archive({}, "", ["link.js"]),
    archive({}, "", [".hidden.js"]),
    archive({}, "", ["native.node"]),
    archive({}, "", ["INDEX.js"]),
    archive({}, "a".repeat(65537), []),
    archive({}, "a".repeat(1024 * 1024), []),
  ])
    expect(() => verifiedFiles(pin, packed)).toThrow("Unsupported npm archive");
});

async function project() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-install-")));
  const root = join(home, "project");
  const manifest = { dependencies: { "is-number": "7.0.0" } };
  const lock = {
    lockfileVersion: 1,
    workspaces: { "": manifest },
    packages: { "is-number": ["is-number@7.0.0", "", {}, number.integrity] },
  };
  const clean = () => rmSync(home, { recursive: true, force: true });
  try {
    mkdirSync(root);
    if (!Bun.spawnSync(["git", "init", "-q"], { cwd: root }).success)
      throw new Error("Git init failed.");
    writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
    writeFileSync(join(root, "bun.lock"), JSON.stringify(lock));
    writeFileSync(join(root, "price.js"), 'export const price = "missing";');
    writeFileSync(
      join(root, "price.test.js"),
      `import {expect,test} from "bun:test";
import isNumber from "is-number";
import {price} from "./price.js";
test("price is numeric",()=>expect(isNumber(price)).toBe(true));`,
    );
    const context = await codeSession(root, join(home, "state"));
    const { db, state } = context;
    const patch = startEdit(context, {
      kind: "patch",
      edits: [{ path: "price.js", before: "missing", after: "19" }],
    });
    if (patch.kind !== "review") throw new Error(patch.message);
    expect(patch.respond("approve").message).toContain("Applied");
    const id = readEdit(db, state.conversationId, null, "turn")?.action.id;
    if (!id) throw new Error("Missing approved edit.");
    const request = prepareVerification(context, [id], null, []);
    return {
      request,
      root,
      db,
      state,
      [Symbol.dispose]() {
        db.close();
        clean();
      },
    };
  } catch (error) {
    clean();
    throw error;
  }
}

test("verification approval alone cannot grant network access", async () => {
  using fixture = await project();
  expect(fixture.request.download?.lines.join("\n")).toContain("is-number@7.0.0");
  const result = await fixture.request.respond("approve");
  expect(result.verdict).toBe("skipped");
  expect(() => readLog(fixture.db, fixture.state.conversationId, null, 1)).toThrow(
    "No command log",
  );
  expect(existsSync(join(fixture.root, "node_modules"))).toBe(false);
});

test.skipIf(process.env.HARNESS_LIVE_INSTALL !== "1")(
  "approved registry files reach both offline containers without modifying the checkout",
  async () => {
    using fixture = await project();
    const result = await fixture.request.respond("approve", "approve");
    expect(result.text).toContain("is-number@7.0.0");
    expect(result.verdict).toBe("fixed");
    const ids = Array.from(result.text.matchAll(/\/logs ([a-f\d-]{36})/g), (match) => match[1]);
    expect(ids).toHaveLength(2);
    for (const id of ids) {
      if (!id) throw new Error("Missing process identifier.");
      const log = readLog(fixture.db, fixture.state.conversationId, id, 1);
      expect(log).toContain("network disabled");
      expect(log).toContain("node_modules/is-number/index.js");
    }
    expect(existsSync(join(fixture.root, "node_modules"))).toBe(false);
  },
  45_000,
);
