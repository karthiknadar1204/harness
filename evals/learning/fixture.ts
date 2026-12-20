import {
  constants,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { shopPath } from "../shop/cases.ts";

const compiled = join(import.meta.dir, "../../apps/cli/dist/harness");
const driver = join(import.meta.dir, "../../apps/cli/test/terminal/pty-driver.py");

export const suites = ["test/ember.test.js", "test/lark.test.js", "test/pearl.test.js"] as const;

function createShop(root: string) {
  cpSync(shopPath, root, { recursive: true });
  writeFileSync(
    join(root, suites[0]),
    [
      'import {expect,test} from "bun:test";',
      'import {createCart,addItem,subtotal} from "../src/cart.js";',
      'test("merging quantities",()=>{',
      '  const cart=addItem(createCart(),{sku:"mug",priceCents:506});',
      '  addItem(cart,{sku:"mug",priceCents:506});',
      "  expect(subtotal(cart)).toBe(1012);",
      "});",
    ].join("\n"),
  );
  writeFileSync(
    join(root, suites[1]),
    [
      'import {expect,test} from "bun:test";',
      'import {createCart,addItem,receipt} from "../src/cart.js";',
      'test("receipt display includes fractional cents and delivery",()=>{',
      '  const cart=addItem(createCart(),{sku:"mug",priceCents:506});',
      '  expect(receipt(cart)).toBe("1 x mug  $5.06\\nTotal  $10.05");',
      "});",
    ].join("\n"),
  );
  writeFileSync(
    join(root, suites[2]),
    [
      'import {expect,test} from "bun:test";',
      'import {createCart,addItem,total} from "../src/cart.js";',
      'test("free shipping threshold",()=>{',
      '  const cart=addItem(createCart(),{sku:"tin",qty:2,priceCents:2500});',
      "  expect(total(cart)).toBe(5000);",
      "});",
    ].join("\n"),
  );
}

export function shop(baseURL: string) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-learning-")));
  const root = join(home, "shop");
  const binary = join(home, "harness");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TERM: "xterm-256color",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    HARNESS_URL: "http://127.0.0.1:1",
  };
  function remove() {
    rmSync(home, { recursive: true, force: true });
  }
  function launch(cwd: string, cmd: string[], input: string | null) {
    const result = Bun.spawnSync(cmd, {
      cwd,
      env,
      stdin: input ? Buffer.from(input) : "ignore",
      timeout: 135000,
    });
    if (!result.success)
      throw new Error(
        [
          `Process failed (${result.signalCode ?? result.exitCode})`,
          result.stderr.toString().slice(-600),
          result.stdout.toString().slice(-500),
        ].join("\n"),
      );
    return result.stdout.toString();
  }
  function session(cwd: string) {
    function exec(...args: string[]) {
      return launch(cwd, [binary, "exec", "--trust-root", cwd, ...args], null);
    }
    function ask(model: string, task: string) {
      return exec(
        "--provider",
        "local",
        "--base-url",
        baseURL,
        "--model",
        model,
        "--context",
        "--context-window",
        "8192",
        task,
      );
    }
    return { exec, ask };
  }
  function approve(command: string, kind: "patch" | "verify", expected: string) {
    launch(
      root,
      ["python3", "-I", "-X", "utf8", driver, binary],
      JSON.stringify([
        { expect: "Trust this directory", timeout: 20 },
        { send: "yes\r" },
        { expect: "/help", timeout: 20 },
        { send: `${command}\r` },
        { expect: `Approve once · ${kind}`, timeout: 20 },
        { send: "y" },
        { expect: expected, timeout: 90 },
        { send: "/exit\r" },
        { expect: "Goodbye.", timeout: 20 },
      ]),
    );
  }
  function edit(path: string, before: string, after: string) {
    approve(
      ["/edit", path, JSON.stringify(before), JSON.stringify(after)].join(" "),
      "patch",
      "Applied",
    );
  }
  const primary = session(root);
  function verify(path: string) {
    approve(`/verify ${path}`, "verify", "Verification · ");
    const report = primary.exec("/report");
    const verdict = report.match(/^Verification · (fixed|passed|regressed)$/m)?.[1];
    if (!verdict || !report.includes(`bun test ./${path}`))
      throw new Error(`Missing sandbox comparison for ${path}`);
    return verdict;
  }
  function separateProject() {
    const copy = join(home, "unrelated");
    mkdirSync(copy);
    for (const name of ["src", "test", "package.json"])
      cpSync(join(root, name), join(copy, name), { recursive: true });
    launch(copy, ["git", "init", "-q"], null);
    return session(copy);
  }
  try {
    copyFileSync(compiled, binary, constants.COPYFILE_FICLONE);
    createShop(root);
    launch(root, ["git", "init", "-q"], null);
    return { ...primary, edit, verify, separateProject, [Symbol.dispose]: remove };
  } catch (error) {
    remove();
    throw error;
  }
}
