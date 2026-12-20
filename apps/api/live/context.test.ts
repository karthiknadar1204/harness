import { expect, test } from "bun:test";
import { join } from "node:path";
import { migrateAccounts } from "@repo/account-db/migrations";
import { fingerprint } from "@repo/contracts/operations";
import { Hono } from "hono";
import { createTerminal, type Terminal } from "../e2e/terminal.ts";
import { createApp } from "../src/app.ts";
import { listen } from "../src/listen.ts";
import { managedModel } from "../src/services/gateway.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";
import { approveTerminal } from "./approve.ts";

async function shopFiles(project: string) {
  const weft = process.env.HARNESS_TEST_WEFT;
  if (weft) {
    const commit = "71b5836fa9f810e3e0af1bd666e133634b9f35b6";
    const files = [
      "src/money.js",
      "src/discount.js",
      "src/cart.js",
      "test/cart.test.js",
      "test/money.test.js",
      "README.md",
      "package.json",
    ];
    for (const path of files) {
      const blob = Bun.spawnSync(
        [
          "git",
          "--no-replace-objects",
          "cat-file",
          "blob",
          `${commit}:packages/agent/fixtures/shop/${path}`,
        ],
        {
          cwd: weft,
          env: {
            PATH: process.env.PATH,
            GIT_NO_LAZY_FETCH: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
          },
        },
      );
      if (!blob.success) throw new Error("Weft shop fixture unavailable.");
      await Bun.write(join(project, path), blob.stdout);
    }
    return files;
  }

  const paths = ["src/money.js", "src/cart.js", "test/money.test.js"] as const;
  await Bun.write(
    join(project, paths[0]),
    "export function formatCents(cents) {\n  const rest = cents % 100;\n  return '$' + Math.floor(cents / 100) + '.' + rest;\n}\n",
  );
  await Bun.write(
    join(project, paths[1]),
    "import { formatCents } from './money.js';\nexport function receipt(items) {\n  const total = items.reduce((sum, price) => sum + price, 0);\n  return 'Total ' + formatCents(total);\n}\n",
  );
  await Bun.write(
    join(project, paths[2]),
    "import { formatCents } from '../src/money.js';\nimport { expect, test } from 'bun:test';\ntest('receipt amount', () => {\n  expect(formatCents(1999)).toBe('$19.99');\n});\n",
  );
  return paths;
}
async function checkout(project: string) {
  const paths = await shopFiles(project);
  for (const args of [
    ["init", "-q"],
    ["add", "."],
    ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "Initial shop"],
  ]) {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd: project,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    expect(proc.exitCode).toBe(0);
  }
  return async () =>
    fingerprint(
      await Promise.all(
        [...paths, ".git/index"].map(async (p) =>
          new Bun.CryptoHasher("sha256")
            .update(await Bun.file(join(project, p)).arrayBuffer())
            .digest("hex"),
        ),
      ),
    );
}

function contextArgs(terminal: Terminal) {
  return ["exec", "--trust-root", terminal.project, "--context", "--model", managedModel];
}

function submitTo(terminal: Terminal) {
  const args = contextArgs(terminal);
  return async function submit(key: string, input: string) {
    const res = await terminal.capture(
      [...args, "--request-id", key, input],
      terminal.origin,
      null,
    );
    if (res.exit !== 0) {
      const manifest = await terminal.capture([...args, "/context"], terminal.origin, null);
      throw new Error(
        `Context check failed (${key}): ${res.stderr.slice(0, 200)} ${manifest.stdout.slice(0, 1800)}`,
      );
    }
    return res.stdout;
  };
}

async function checkContext(terminal: Terminal) {
  const checksum = await checkout(terminal.project);
  const before = await checksum();
  const submit = submitTo(terminal);
  const question =
    "Where does the receipt total come from? Identify the money formatter, its caller and a test that directly imports and exercises the formatter. Cite each source.";
  const answer = await submit("ask-1", question);
  expect(answer).toContain("formatCents");
  for (const path of ["src/money.js", "src/cart.js", "test/money.test.js"])
    expect(answer).toContain(`${path}:`);
  expect(await submit("ask-1", question)).toBe(answer);
  const context = await submit("inspect-1", "/context");
  expect(context).toMatch(/Estimated input [1-9]\d*\/[1-9]\d* tokens incl\. schema [1-9]\d*/);
  expect(context).toMatch(/Provider reported [1-9]\d* input · [1-9]\d* output/);
  expect(await submit("mode-1", "/mode plan")).toContain("Plan");
  await Bun.sleep(80000);
  const plan = await submit(
    "plan-1",
    "Plan a change to always format cents with two digits in the receipt total. Include tests and risks.",
  );
  for (const heading of ["Changes", "Dependencies", "Risks", "Checks"])
    expect(plan).toContain(heading);
  expect(await submit("approve-1", "/approve-plan plan-1")).toContain("Plan approved.");
  expect(await submit("mode-2", "/mode")).toContain("Plan");
  expect(await checksum()).toBe(before);
  await Bun.write(join(terminal.project, "src/money.js"), "export const formatCents = String;");
  const replay = await terminal.capture(
    [
      ...contextArgs(terminal),
      "--request-id",
      "plan-1",
      "Plan a change to always format cents with two digits in the receipt total. Include tests and risks.",
    ],
    terminal.origin,
    null,
  );
  expect(replay.exit).toBe(1);
  expect(replay.stderr).toContain("verify");
}

async function checkCode(terminal: Terminal) {
  const checksum = await checkout(terminal.project);
  const before = await checksum();
  const submit = submitTo(terminal);
  expect(await submit("mode-code", "/mode code")).toContain("Code");
  const prompt =
    "Change src/money.js so formatCents prints $10.05 for 1005 cents. Propose just the small one-line change to the existing return statement. Keep the tests unchanged.";
  const answer = await submit("price", prompt);
  expect(answer).toContain("Proposed changes only.");
  expect(answer).toContain("/apply price");
  expect(await submit("price", prompt)).toBe(answer);
  const blocked = await terminal.execProject("account", "no-terminal", "/apply price");
  expect(blocked.exit).toBe(1);
  expect(await checksum()).toBe(before);
  const approve = [{ expect: "Approve once" }, { send: "y" }];
  const apply = await terminal.interact([
    { send: "/apply price\r" },
    { expect: "src/money.js" },
    ...approve,
    { expect: "Applied" },
    { send: "/diff\r" },
    { expect: "src/money.js" },
  ]);
  expect(apply.stderr).toBe("");
  expect(apply.exit).toBe(0);
  expect(await checksum()).not.toBe(before);
  const undo = await terminal.interact([
    { send: "/undo\r" },
    ...approve,
    { expect: "Undone" },
    { send: "/undo\r" },
    { expect: "Already undone" },
  ]);
  expect(undo.stderr).toBe("");
  expect(undo.exit).toBe(0);
  expect(await checksum()).toBe(before);
}

async function runLive(check: (terminal: Terminal) => Promise<void>) {
  const apiKey = process.env.AI_GATEWAY_API_KEY;
  if (!apiKey) throw new Error("Gateway key required.");
  const database = await createTestDatabase();
  const { db } = database;
  try {
    await migrateAccounts(db);
    const router = new Hono();
    const server = listen(router, 0);
    try {
      const origin = server.url.origin;
      const { auth, signIn } = await testAccounts(db, origin);
      const account = await signIn("context");
      router.route(
        "/",
        createApp({
          auth,
          db,
          generation: { apiKey, dailyLimitUsd: "0.10", requestsPerMinute: 14 },
        }),
      );
      const terminal = await createTerminal(origin);
      try {
        await approveTerminal(terminal, account.headers);
        await check(terminal);
        const { rows } = await db.$client.query<{ n: number }>(
          "SELECT COUNT(*)::int AS n FROM operation_attempts",
        );
        return rows[0]?.n ?? 0;
      } finally {
        await terminal.close();
      }
    } finally {
      await server.stop(true);
    }
  } finally {
    await database.close();
  }
}

test.skipIf(process.env.HARNESS_LIVE_CONTEXT !== "1")(
  "Ask and Plan use verified source ranges, replay and leave the checkout unchanged",
  async () => {
    const attempts = await runLive(checkContext);
    expect(attempts).toBeGreaterThanOrEqual(4);
    expect(attempts).toBeLessThanOrEqual(12);
  },
  360000,
);

test.skipIf(process.env.HARNESS_LIVE_CODE !== "1")(
  "Code replays a real proposal, requires approval and restores the checkout across CLI restarts",
  async () => {
    const attempts = await runLive(checkCode);
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(attempts).toBeLessThanOrEqual(6);
  },
  180000,
);
