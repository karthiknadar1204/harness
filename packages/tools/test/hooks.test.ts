import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint } from "@repo/contracts/operations";
import { openJournal } from "@repo/session";
import { workspaceIdentity } from "@repo/workspace";
import { sandboxImage } from "@repo/workspace/sandbox";
import { hookGrants, hookList, prepareHook } from "../src/hooks.ts";

const hook = {
  name: "audit",
  purpose: "Check a receipt",
  event: "before-commit",
  entry: "hooks/audit.ts",
  files: ["price.ts"],
  timeoutMs: 5000,
  maxOutputBytes: 2048,
};
const script = `console.log(await Bun.file("price.ts").text());
console.log(await Bun.file("other.ts").exists(),Bun.env.HARNESS_URL??"private");
console.log("/run bun ./forbidden.ts");`;
async function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "hook-")));
  const root = join(home, "repo");
  mkdirSync(join(root, ".agents"), { recursive: true });
  mkdirSync(join(root, "hooks"));
  const write = (path: string, text: string) => writeFileSync(join(root, path), text);
  const configure = (value: object) =>
    write(".agents/hooks.json", JSON.stringify({ hooks: [value] }));
  configure(hook);
  write(hook.entry, script);
  write("price.ts", "cents");
  write("other.ts", "not authorized");
  const db = await openJournal({
    root,
    stateDir: join(home, "state"),
    scope: { kind: "project", account: null, profile: "default", worktreeId: fingerprint(root) },
  });
  const workspace = { root, identity: workspaceIdentity(root), protectedRoots: [] };
  const prepare = (verb: "enable" | "disable" | "run") =>
    prepareHook(db, workspace, verb, "audit", "before-commit");
  const run = (verb: "enable" | "disable" | "run") =>
    prepare(verb).run(crypto.randomUUID(), AbortSignal.timeout(15000));
  return {
    write,
    db,
    workspace,
    configure,
    prepare,
    run,
    [Symbol.dispose]() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("only reviewed hooks may run and the opt-in is bound to code, declared limits and paths", async () => {
  using f = await fixture();
  expect(hookList(f.db, f.workspace)).toContain("disabled");
  expect(() => f.prepare("run")).toThrow("disabled");
  await f.run("enable");
  expect(hookGrants(f.db)).toHaveLength(1);
  const approved = f.prepare("run");
  f.write("price.ts", "edited");
  await expect(approved.run(crypto.randomUUID(), AbortSignal.timeout(5000))).rejects.toThrow(
    "changed",
  );
  expect(f.prepare("run").digest).not.toBe(approved.digest);
  f.write(hook.entry, "console.log('new')");
  expect(() => f.prepare("run")).toThrow("disabled");
  f.configure({ ...hook, timeoutMs: 30000 });
  expect(() => f.prepare("enable")).toThrow("Invalid");
  await f.run("disable");
  expect(hookGrants(f.db)).toHaveLength(0);
  f.configure({ ...hook, network: true });
  expect(() => f.prepare("enable")).toThrow("Invalid");
  f.configure({ ...hook, files: [".env"] });
  expect(() => f.prepare("enable")).toThrow("Invalid");
  f.configure({ ...hook, files: ["dist/app.js"] });
  expect(() => f.prepare("enable")).toThrow("excluded");
});

const installed =
  Bun.which("docker") &&
  Bun.spawnSync(
    ["docker", "--host=unix:///var/run/docker.sock", "image", "inspect", sandboxImage],
    { timeout: 5000 },
  ).success;
test.skipIf(!installed && process.env.HARNESS_REQUIRE_SANDBOX !== "1")(
  "a repository hook receives only opted-in files and returns inert text",
  async () => {
    using f = await fixture();
    await f.run("enable");
    const result = await f.run("run");
    expect(result.status).toBe("completed");
    expect(result.text).toContain("cents");
    expect(result.text).toContain("false private");
    expect(result.text).toContain("Untrusted output");
    expect(result.text).toContain("/run bun ./forbidden.ts");
    expect(hookGrants(f.db)).toHaveLength(1);
  },
  30000,
);
