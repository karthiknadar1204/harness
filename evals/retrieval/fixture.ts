import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { workspaceIdentity } from "../../packages/workspace/src/index.ts";

export type Size = "small" | "large";

export const definition = "src/pricing/coupon.ts";
export const caller = "src/checkout/cart.ts";
export const testPath = "test/checkout.test.ts";
export const expected = [definition, caller, testPath];

const files = {
  [definition]: `export function couponDiscount(subtotal: number, code: string) {
  return code === "SAVE10" ? Math.floor(subtotal / 10) : 0;
}`,
  [caller]: `import { couponDiscount as savings } from "../pricing/coupon";
export function checkoutTotal(subtotal: number, coupon: string) {
  return subtotal - savings(subtotal, coupon);
}`,
  [testPath]: `import { expect, test } from "bun:test";
import { checkoutTotal } from "../src/checkout/cart";
test("uppercase checkout", () => expect(checkoutTotal(500, "SAVE10")).toBe(450));
test("lowercase checkout", () => expect(checkoutTotal(500, "save10")).toBe(450));`,
  "src/analytics/campaign.ts":
    "export function couponDiscount(gross: number, net: number) { return gross - net; }",
  "src/analytics/summary.ts": `import { couponDiscount } from "./campaign";
export const savingsReport = (gross: number, net: number) => couponDiscount(gross, net);`,
  "src/shipping/rates.ts":
    "export const shippingDiscount = (total: number) => total >= 5000 ? 500 : 0;",
  "src/checkout/shipping.ts": `import { shippingDiscount } from "../shipping/rates";
export const shippingCharge = (total: number) => 500 - shippingDiscount(total);`,
  "src/catalog/currency.ts": "export const currency = (cents: number) => (cents / 100).toFixed(2);",
  "test/shipping.test.ts": `import { expect, test } from "bun:test";
import { shippingCharge } from "../src/checkout/shipping";
test("delivery", () => expect(shippingCharge(6000)).toBe(0));`,
};

function seed(root: string, size: Size) {
  function write(path: string, text: string) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${text}\n`, { flag: "wx" });
  }
  for (const [path, text] of Object.entries(files)) write(path, text);
  if (size === "small") return;
  for (let region = 0; region < 20; region++) {
    for (let tier = 0; tier < 25; tier++) {
      const name = `shippingRate${region}Tier${tier}`;
      write(
        `src/shipping/region-${region}/tier-${tier}.ts`,
        `import { shippingDiscount } from "../rates";
export function ${name}(total: number) {
  return Math.max(0, ${500 + tier + region} - shippingDiscount(total));
}`,
      );
    }
  }
}

export async function createFixture(size: Size) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-retrieval-")));
  function remove() {
    rmSync(root, { recursive: true, force: true });
  }
  async function run(cmd: string[]) {
    const child = Bun.spawn(cmd, {
      cwd: root,
      env: {
        HOME: root,
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: "1",
        NO_COLOR: "1",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10000,
    });
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]);
    return { exit, stdout, stderr };
  }
  async function git(...args: string[]) {
    const { exit, stdout, stderr } = await run([
      "git",
      "-c",
      `core.hooksPath=${devNull}`,
      "-c",
      "user.name=Harness",
      "-c",
      "user.email=test@example.com",
      ...args,
    ]);
    if (exit !== 0) throw new Error(`Fixture Git operation failed. ${stderr}`);
    return stdout.trim();
  }
  async function check() {
    const { exit, stdout, stderr } = await run([process.execPath, "test", "./test"]);
    const output = stdout + stderr;
    function passed(name: string) {
      if (output.includes(`(pass) ${name}`)) return true;
      if (output.includes(`(fail) ${name}`)) return false;
      throw new Error(`Missing result for ${name}. ${output}`);
    }
    return {
      exit,
      uppercase: passed("uppercase checkout"),
      lowercase: passed("lowercase checkout"),
      delivery: passed("delivery"),
    };
  }
  try {
    seed(root, size);
    await git("init", "-q", "-b", "main");
    await git("add", ".");
    await git("commit", "-qm", "Seed checkout");
    if (await git("status", "--porcelain")) throw new Error("Expected a clean fixture.");
    const count = (await git("ls-files")).split("\n").length;
    const workspace = { root, identity: workspaceIdentity(root), protectedRoots: [] };
    return { workspace, count, check, git, [Symbol.dispose]: remove };
  } catch (error) {
    remove();
    throw error;
  }
}

export type Fixture = Awaited<ReturnType<typeof createFixture>>;
