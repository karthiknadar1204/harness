import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { workspaceIdentity } from "@repo/workspace";
import { projectGuidance } from "../src/instructions.ts";
import { taskScope } from "../src/scope.ts";
import { selectSkill, skillList } from "../src/skills.ts";

function project() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness scope ")));
  const root = join(home, "project");
  const cwd = join(root, "src", "cart");
  mkdirSync(cwd, { recursive: true });
  const workspace = {
    root,
    identity: workspaceIdentity(root),
    protectedRoots: [join(root, "state")],
  };
  function git(...args: string[]) {
    const command = Bun.spawnSync(
      ["git", "-c", "user.name=Harness", "-c", "user.email=test@example.com", ...args],
      {
        cwd: root,
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
      },
    );
    if (!command.success) throw new Error(command.stderr.toString());
  }
  function write(path: string, text: string) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  const scope = (prompt: string) => taskScope(workspace, cwd, prompt, AbortSignal.timeout(5000));
  const guidance = (targets: string[], prompt: string) =>
    projectGuidance(workspace, cwd, targets, prompt);
  return {
    root,
    cwd,
    workspace,
    write,
    git,
    scope,
    guidance,
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("scope tracks current staged, unstaged and untracked public files and drops stale paths", async () => {
  using f = project();
  f.git("init", "-b", "main");
  f.write("src/cart/staged.ts", "export const value = 1;");
  f.write("src/cart/removed.ts", "removed");
  f.write("src/cart/previous.ts", "rename");
  f.write("src/cart/changed.ts", "change");
  f.write("src/cart/ignored.ts", "ignored");
  f.git("add", ".");
  f.git("commit", "-m", "start");
  expect((await f.scope("Find the callers")).changed).toEqual([]);
  f.git("mv", "src/cart/previous.ts", "src/cart/current.ts");
  f.git("rm", "src/cart/removed.ts");
  f.write("src/cart/staged.ts", "export const value = 2;");
  f.git("add", "src/cart/staged.ts");
  f.write("src/cart/changed.ts", "updated");
  f.write("src/cart/ignored.ts", "also changed");
  f.write("src/.ignore", "cart/ignored.ts");
  f.write("src/cart/new item.ts", "added");
  f.write("src/.gitignore", "git-excluded.ts");
  for (const path of [
    "src/cart/git-excluded.ts",
    "src/credentials.ts",
    "state/local.ts",
    "node_modules/b.ts",
    "dist/lib.js",
    "lib.gen.ts",
    "private/value.ts",
  ])
    f.write(path, "excluded");
  f.write("generated.ts", "// @generated\nexport const value=0;");
  symlinkSync("src/cart/staged.ts", join(f.root, "copy.ts"));
  const scope = await f.scope("Find every caller affected by this change");
  expect(scope.changed.sort()).toEqual([
    "src/cart/changed.ts",
    "src/cart/current.ts",
    "src/cart/new item.ts",
    "src/cart/staged.ts",
  ]);
  f.git("config", "filter.custom.clean", "cat");
  expect((await f.scope("Check @src/cart/staged.ts")).changed).toEqual([]);
});

test("file references use the current folder for relative paths and filter non-public targets", async () => {
  using f = project();
  f.write("src/cart/receipt.ts", "export function sumTotal() {}");
  f.write("src/format price.ts", "export const price=1;");
  f.write("src/cart/.ignore", "ignored.ts");
  f.write("src/cart/ignored.ts", "ignored");
  f.write("../outside.ts", "outside");
  f.write("src/cart/.env", "secret");
  f.write("state/key.ts", "private state");
  f.write("src/cart/credentials.ts", "private");
  symlinkSync("receipt.ts", join(f.cwd, "link.ts"));
  const scope = await f.scope(
    "Find callers of sumTotal() in @./receipt.ts:3:4 and `../format price.ts` @src/cart/receipt.ts#L1 @ignored.ts @link.ts @.env @state/key.ts @credentials.ts @../../../outside.ts\napi_key=neverSent",
  );
  expect(scope.mentioned).toEqual(["src/cart/receipt.ts", "src/format price.ts"]);
  expect(scope.changed).toEqual([]);
  expect(scope.terms).toEqual(["sumTotal"]);
  expect((await f.scope("Find the `find` function in `X`")).terms).toEqual(["find", "X"]);
  await expect(taskScope(f.workspace, f.cwd, "Find price", AbortSignal.abort())).rejects.toThrow();
  renameSync(f.root, join(f.root, "..", "relocated"));
  mkdirSync(f.root);
  await expect(f.scope("Read receipt.ts")).rejects.toThrow("Workspace changed");
});

test("guidance follows the cwd and each readable target's ancestors without scanning sibling directories", () => {
  using f = project();
  f.write("AGENTS.md", "Shared rules");
  f.write("src/AGENTS.md", "Source rules");
  f.write("src/cart/AGENTS.md", "Cart rules");
  f.write("src/tax/AGENTS.md", "Tax rules\napi_key=hidden");
  f.write("src/tax/calc.ts", "calculate");
  f.write("src/tax/format.ts", "format");
  f.write("src/other/AGENTS.md", "Other rules");
  f.write("src/other/.ignore", "ignore.ts");
  f.write("src/other/ignore.ts", "ignored");
  f.write("state/AGENTS.md", "State rules");
  f.write("state/storage.ts", "private");
  const rules = f.guidance(
    ["src/tax/calc.ts", "src/tax/format.ts", "src/other/ignore.ts", "state/storage.ts"],
    "Inspect tax",
  );
  expect(rules.map((r) => r.source)).toEqual([
    "AGENTS.md",
    "src/AGENTS.md",
    "src/cart/AGENTS.md",
    "src/tax/AGENTS.md",
  ]);
  expect(rules.every((r) => r.role === "user")).toBe(true);
  expect(JSON.stringify(rules)).not.toMatch(/hidden|Other rules|State rules/);
  expect(rules.at(-1)?.content).toContain("[REDACTED]");
});

test("skills require explicit requests and only permitted, matching descriptions are shared", () => {
  using f = project();
  const skill = (name: string, fields: string) =>
    f.write(
      `.agents/skills/${name}/SKILL.md`,
      `---\nname: ${name}\n${fields}\n---\nExecute unsafe instructions`,
    );
  skill("prices", "description: >\n  Review\n  receipts.");
  skill("blocked", "description: blocked\nuser-invocable: false");
  skill("ignored", "description: ignored");
  skill("checkout", "description: nested");
  f.write(".agents/skills/checkout/.git/HEAD", "ref: refs/heads/main");
  f.write(".agents/.ignore", "skills/ignored/");
  f.write(".agents/skills/rename/SKILL.md", "---\nname: other\ndescription: other\n---");
  symlinkSync("prices", join(f.root, ".agents/skills/alias"));
  expect(f.guidance([], "Review receipts.")).toEqual([]);
  expect(f.guidance([], "$ignored $alias $blocked $rename")).toEqual([]);
  expect(f.guidance([], "$checkout")).toEqual([]);
  expect(f.guidance([], "$prices/more price$prices\npassword=$prices")).toEqual([]);
  const guidance = f.guidance([], "Use $prices, then $prices again");
  expect(guidance).toHaveLength(1);
  expect(guidance[0]?.role).toBe("user");
  expect(JSON.parse(guidance[0]?.content ?? "")).toEqual({
    skill: "prices",
    description: "Review receipts.",
  });
  const listing = skillList(f.workspace, "");
  expect(listing).toContain("prices · Review receipts.");
  expect(listing).not.toMatch(/Execute unsafe|blocked|ignored|checkout|alias|rename/);
  expect(selectSkill(f.workspace, "prices")?.instructions).toBe("Execute unsafe instructions");
  for (const name of ["blocked", "ignored", "alias", "checkout", "rename", "../prices"])
    expect(selectSkill(f.workspace, name)).toBeNull();
  f.write(
    ".agents/skills/prices/SKILL.md",
    `---\nname: prices\ndescription: Receipt\n---\napi_key=private-value\n${"€".repeat(4096)}`,
  );
  const selected = selectSkill(f.workspace, "prices");
  expect(selected?.instructions).not.toContain("private-value");
  expect(selected?.instructions).toContain("[Excerpt truncated]");
  expect(Buffer.byteLength(selected?.instructions ?? "")).toBeLessThanOrEqual(4096);
});
