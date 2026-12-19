import { expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { openJournal, readEdit, readLog, readReport } from "@repo/session";
import { startEdit } from "@repo/tools";
import { sandboxImage } from "@repo/workspace/sandbox";
import { coupons, pricing, shopPath } from "../../../evals/shop/cases.ts";
import { prepareVerification } from "../src/index.ts";
import { codeSession } from "./checkout.ts";

const docker = Bun.which("docker");
const installed =
  docker &&
  Bun.spawnSync([docker, "--host=unix:///var/run/docker.sock", "image", "inspect", sandboxImage], {
    timeout: 5000,
  }).success;

const live = test.skipIf(!installed && process.env.HARNESS_REQUIRE_SANDBOX !== "1");

function checkout(root: string) {
  cpSync(shopPath, root, { recursive: true });
  function git(...args: string[]) {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: devNull,
        GIT_OPTIONAL_LOCKS: "0",
      },
    });
    if (!result.success) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  }
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.name=Shop",
    "-c",
    "user.email=shop@example.test",
    "commit",
    "-qm",
    "Initial shop",
  );
  const cart = join(root, "src/cart.js");
  appendFileSync(cart, "\nexport const currency = 'USD';\n");
  git("add", "src/cart.js");
  appendFileSync(cart, "\nexport const locale = 'en';\n");
  writeFileSync(join(root, "draft.txt"), "local work");
  return () => {
    const paths = git("ls-files", "-co", "--exclude-standard", "-z").split("\0").filter(Boolean);
    return [".git/index", ...paths].map((path) => [path, readFileSync(join(root, path))]);
  };
}

async function shop() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-shop-")));
  const clean = () => rmSync(home, { recursive: true, force: true });
  try {
    const root = join(home, "shop");
    const capture = checkout(root);
    const context = await codeSession(root, join(home, "state"));
    const { db, state } = context;
    function apply(path: string, before: string, after: string) {
      const action = startEdit(context, { kind: "patch", edits: [{ path, before, after }] });
      if (action.kind !== "review") throw new Error(action.message);
      expect(action.respond("approve").message).toContain("Applied");
      const id = readEdit(db, state.conversationId, null, "turn")?.action.id;
      if (!id) throw new Error("Missing approved edit.");
      return id;
    }
    return {
      root,
      capture,
      context,
      apply,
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

test("denied, cancelled and stale shop checks never dispatch a command", async () => {
  using fixture = await shop();
  const { root, context, apply } = fixture;
  const { db, state } = context;
  const id = apply("src/money.js", "Math.trunc", "Math.floor");
  const prepare = () => prepareVerification(context, [id], null, pricing.independent);
  expect((await prepare().respond("deny")).verdict).toBe("skipped");
  expect((await prepare().respond("cancel")).verdict).toBe("skipped");
  const request = prepare();
  appendFileSync(join(root, "test/checkout.test.js"), "\n");
  const original = fixture.capture();
  const stale = await request.respond("approve");
  expect(stale.verdict).toBe("unverified");
  expect(stale.text).toContain("changed");
  expect(readReport(db, state.conversationId, id)).toBe(stale.text);
  expect(() => readLog(db, state.conversationId, null, 1)).toThrow("No command log");
  expect(fixture.capture()).toEqual(original);
});

live(
  "independent shop checks catch a new regression after two fixes and preserve the checkout",
  async () => {
    using fixture = await shop();
    const { context, capture, apply } = fixture;
    const { options, state } = context;
    async function evaluate(path: string, before: string, after: string, scenario: typeof pricing) {
      const id = apply(path, before, after);
      const original = capture();
      const request = prepareVerification(context, [id], null, scenario.independent);
      const result = await request.respond("approve");
      expect(capture()).toEqual(original);
      expect(result.text).toContain(path);
      for (const file of scenario.independent) expect(result.text).toContain(file.path);
      using reader = await openJournal(options);
      expect(readReport(reader, state.conversationId, id)).toBe(result.text);
      return result.verdict;
    }

    expect(await evaluate("src/money.js", "Math.trunc", "Math.floor", pricing)).toBe(
      "pre-existing",
    );
    expect(
      await evaluate(
        "src/money.js",
        "value % 100",
        'String(value % 100).padStart(2, "0")',
        pricing,
      ),
    ).toBe("fixed");
    expect(
      await evaluate("src/discount.js", "code.trim()", "code.trim().toUpperCase()", coupons),
    ).toBe("fixed");
    expect(await evaluate("src/money.js", "amount < 0", "amount < -100", pricing)).toBe(
      "regressed",
    );
  },
  90_000,
);

live(
  "a developer change during verification invalidates the verdict without reverting the work",
  async () => {
    using fixture = await shop();
    const { context, capture, apply, root } = fixture;
    const id = apply("src/money.js", "Math.trunc", "Math.floor");
    const request = prepareVerification(context, [id], "test/checkout.test.js", []);
    const checking = request.respond("approve");
    appendFileSync(join(root, "draft.txt"), "\nnew local work");
    const changed = capture();
    const result = await checking;
    expect(result.verdict).toBe("unverified");
    expect(result.text).toContain("/logs ");
    expect(result.text).toContain("checkout or Git index changed");
    expect(capture()).toEqual(changed);
  },
  30_000,
);
