import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceIdentity } from "@repo/workspace";
import { prepareGitPublish, reconcileGitPublish, stagedDiff } from "../src/git.ts";

function repository() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-publication-")));
  const root = join(home, "shop");
  const remote = join(home, "remote.git");
  function git(cwd: string, ...args: string[]) {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
      timeout: 5000,
    });
    if (!result.success) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }
  git(home, "init", "-q", "-b", "feature/pay", root);
  git(home, "init", "-q", "--bare", "-b", "feature/pay", remote);
  const run = (...args: string[]) => git(root, ...args);
  const origin = (...args: string[]) => git(remote, ...args);
  run("config", "user.name", "Test Author");
  run("config", "user.email", "test@example.test");
  run("remote", "add", "origin", remote);
  const workspace = {
    root,
    identity: workspaceIdentity(root),
    protectedRoots: [join(home, "state")],
  };
  const signal = AbortSignal.timeout(30000);
  const prepare = (input: Parameters<typeof prepareGitPublish>[1]) =>
    prepareGitPublish(workspace, input, signal);
  const commit = (message: string) => prepare({ tool: "commit", message });
  const push = () => prepare({ tool: "push" });
  const inspect = (recovery: string | undefined) =>
    reconcileGitPublish(workspace, recovery ?? "", signal);
  function stage(path: string, text: string) {
    writeFileSync(join(root, path), text);
    run("add", "--", path);
  }
  return {
    root,
    workspace,
    remote,
    run,
    origin,
    signal,
    stage,
    prepare,
    commit,
    push,
    inspect,
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("only staged blobs reach the commit and a separately approved push can be reconciled after a lost response", async () => {
  using t = repository();
  const marker = join(t.root, "hook-ran");
  for (const path of [
    join(t.root, ".git", "hooks", "reference-transaction"),
    join(t.root, ".git", "hooks", "pre-push"),
    join(t.remote, "hooks", "post-receive"),
  ]) {
    writeFileSync(path, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  }
  t.stage("total.ts", "export const total=200;\n");
  writeFileSync(join(t.root, "total.ts"), "export const total=500;\n");
  expect(stagedDiff(t.workspace)).toContain("+export const total=200;");
  const action = await t.commit("Fix totals");
  expect(action.lines.join("\n")).toContain('"total.ts"');
  expect(action.recovery).not.toContain("Fix totals");
  expect(t.run("rev-parse", "--revs-only", "HEAD")).toBe("");
  expect(await action.run(crypto.randomUUID(), t.signal)).toMatchObject({ status: "completed" });
  expect(t.run("show", "HEAD:total.ts")).toBe("export const total=200;");
  expect(t.run("status", "--porcelain")).toContain("M total.ts");
  expect(await t.inspect(action.recovery)).toMatchObject({ status: "completed" });
  expect(await action.run(crypto.randomUUID(), t.signal)).toMatchObject({ status: "failed" });
  expect(t.run("rev-list", "--count", "HEAD")).toBe("1");
  const push = await t.push();
  expect(push.lines.join("\n")).toContain(t.remote);
  expect(t.origin("rev-parse", "--revs-only", "HEAD")).toBe("");
  expect(await t.inspect(push.recovery)).toMatchObject({ status: "failed" });
  expect(await push.run(crypto.randomUUID(), t.signal)).toMatchObject({ status: "completed" });
  expect(t.origin("rev-parse", "HEAD")).toBe(t.run("rev-parse", "HEAD"));
  expect(await t.inspect(push.recovery)).toMatchObject({ status: "completed" });
  expect(await push.run(crypto.randomUUID(), t.signal)).toMatchObject({ status: "failed" });
  expect(t.origin("rev-list", "--count", "HEAD")).toBe("1");
  expect(existsSync(marker)).toBeFalse();
  await expect(t.push()).rejects.toThrow("Already pushed");
}, 30000);

test("changed selection, switched branch and remote movement invalidate approval", async () => {
  using t = repository();
  t.stage("amount.ts", "const value=10;");
  const initial = await t.commit("Set initial amount");
  t.stage("amount.ts", "const value=100;");
  expect((await initial.run(crypto.randomUUID(), t.signal)).status).toBe("failed");
  const switched = await t.commit("Branch test");
  t.run("symbolic-ref", "HEAD", "refs/heads/other");
  expect((await switched.run(crypto.randomUUID(), t.signal)).status).toBe("failed");
  t.run("symbolic-ref", "HEAD", "refs/heads/feature/pay");
  t.run("commit", "-qm", "Initial");
  const first = t.run("rev-parse", "HEAD");
  t.stage("amount.ts", "const value=200;");
  const update = await t.commit("Update totals");
  expect((await update.run(crypto.randomUUID(), t.signal)).status).toBe("completed");
  const push = await t.push();
  t.run("push", "-q", "origin", `${first}:refs/heads/feature/pay`);
  expect((await push.run(crypto.randomUUID(), t.signal)).status).toBe("failed");
  expect(t.origin("rev-parse", "HEAD")).toBe(first);
  const retry = await t.push();
  expect((await retry.run(crypto.randomUUID(), t.signal)).status).toBe("completed");
  expect(t.origin("rev-parse", "HEAD")).toBe(t.run("rev-parse", "HEAD"));
  t.run("reset", "--soft", first);
  await expect(t.push()).rejects.toThrow("rewrite remote history");
}, 30000);

test("publishing refuses secrets, unsafe origins, malformed recovery and local PRs", async () => {
  using t = repository();
  t.stage(".env", "PRIVATE=unsafe");
  await expect(t.commit("Save")).rejects.toThrow("Protected file");
  t.run("rm", "--cached", ".env");
  t.stage("input.ts", "const password='sensitive';");
  await expect(t.commit("Save")).rejects.toThrow("potential secrets");
  t.run("commit", "-qm", "Secret");
  t.stage("input.ts", "const name='safe';");
  t.run("commit", "-qm", "Removed");
  await expect(t.push()).rejects.toThrow("potential secrets");
  await expect(t.prepare({ tool: "pr", base: "main", title: "Review" })).rejects.toThrow(
    "GitHub origin",
  );
  expect((await t.inspect("{}")).status).toBe("uncertain");
  t.run("remote", "set-url", "origin", "https://user:secret@github.com/sample/repo");
  await expect(t.push()).rejects.toThrow("GitHub origin");
  t.run("config", "remote.origin.pushurl", t.remote);
  await expect(t.push()).rejects.toThrow("Unsupported Git configuration");
}, 30000);
test("an interrupted push is checked against the real remote before a fresh retry", async () => {
  using t = repository();
  t.stage("total.ts", "export const total=200;");
  const commit = await t.commit("First total");
  expect((await commit.run(crypto.randomUUID(), t.signal)).status).toBe("completed");
  const first = t.run("rev-parse", "HEAD");
  t.stage("total.ts", "export const total=500;");
  t.run("commit", "-qm", "Second total");
  expect(await t.inspect(commit.recovery)).toEqual({
    status: "completed",
    text: `Committed ${first} on feature/pay.`,
  });
  const pending = await t.push();
  const reviewedHead = t.run("rev-parse", "HEAD");
  const lock = join(t.remote, "refs/heads/feature/pay.lock");
  mkdirSync(join(t.remote, "refs/heads/feature"));
  writeFileSync(lock, "", { flag: "wx" });
  expect((await pending.run(crypto.randomUUID(), t.signal)).status).toBe("uncertain");
  expect((await t.inspect(pending.recovery)).status).toBe("failed");
  expect(t.origin("rev-parse", "--revs-only", "HEAD")).toBe("");
  rmSync(lock);
  const retry = await t.push();
  expect(retry.recovery).toBe(pending.recovery);
  const result = await retry.run(crypto.randomUUID(), t.signal);
  const remoteHead = t.origin("rev-parse", "--revs-only", "refs/heads/feature/pay");
  expect({ result, remoteHead }).toMatchObject({
    result: { status: "completed" },
    remoteHead: reviewedHead,
  });
  expect(await t.inspect(pending.recovery)).toEqual(result);
  expect(t.origin("rev-list", "--count", "HEAD")).toBe("2");
}, 30000);
