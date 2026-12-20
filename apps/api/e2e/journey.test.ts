import { expect } from "bun:test";
import { devNull } from "node:os";
import { join } from "node:path";
import { historyDetailSchema, historyListSchema, redactHistoryText } from "@repo/contracts/history";
import type { Page } from "playwright";
import { z } from "zod";
import { confirm } from "./device.ts";
import { deviceTest } from "./fixture.ts";
import { secondModel } from "./preferences.ts";
import { events, type Terminal } from "./terminal.ts";

const prompt = "Should a subtotal multiply price by quantity? Reply only YES.";
const source = "export const subtotal = (price, qty) => price + qty;\n";
const fixed = source.replace("+", "*");
const check = `import { expect, test } from "bun:test";
import { subtotal } from "./cart.js";
test("line item subtotal", () => expect(subtotal(20, 2)).toBe(40));
`;

function git(project: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: project,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (!result.success) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

async function checkout(project: string) {
  git(project, "init", "-b", "cart");
  await Bun.write(join(project, "cart.js"), source);
  await Bun.write(join(project, "cart.test.js"), check);
  git(project, "add", "cart.js", "cart.test.js");
  git(
    project,
    "-c",
    "user.name=Harness",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-m",
    "Cart",
  );
  await Bun.write(join(project, "notes.md"), "My staged change\n");
  git(project, "add", "notes.md");
  await Bun.write(join(project, "notes.md"), "My unstaged change\n");
}

type Steps = Parameters<Terminal["shell"]>[1];

async function run(terminal: Terminal, args: string[], steps: Steps) {
  const result = await terminal.shell(args, [
    { expect: "/help" },
    ...steps,
    { send: "/exit\r" },
    { expect: "Goodbye." },
  ]);
  if (result.exit !== 0) throw new Error(`${result.stderr}\n${result.stdout.slice(-2000)}`);
  expect(result.stderr).toBe("");
}

const edit = { send: '/edit cart.js "price + qty" "price * qty"\r' };
const patch = [{ expect: "Approve once · patch" }, { send: "y" }, { expect: "Applied · Turn" }];
const undo = [
  { send: "/undo\r" },
  { expect: "Undo ·" },
  { expect: "Approve once · patch" },
  { send: "y" },
  { expect: "Undone · Turn" },
];

function verify(outcome: "fixed" | "regressed") {
  return [
    { send: "/verify cart.test.js\r" },
    { expect: "Network    disabled" },
    { expect: "bun test ./cart.test.js" },
    { expect: "Approve once · verify" },
    { send: "y" },
    { expect: `Verification · ${outcome}`, timeout: 18 },
  ];
}

async function testEdits(terminal: Terminal) {
  const cart = Bun.file(join(terminal.project, "cart.js"));
  await run(
    terminal,
    [],
    [
      { send: "/mode code\r" },
      { expect: "Mode set to Code." },
      edit,
      { expect: "Approve once · patch" },
      { send: "n" },
      { expect: "Denied" },
    ],
  );
  expect(await cart.text()).toBe(source);
  await run(terminal, [], [edit, ...patch, ...verify("fixed"), ...undo]);
  expect(await cart.text()).toBe(source);
  await run(terminal, [], [edit, ...patch, ...verify("fixed")]);
  expect(await cart.text()).toBe(fixed);
  await run(
    terminal,
    [],
    [
      { send: '/edit cart.js "price * qty" "price - qty"\r' },
      ...patch,
      ...verify("regressed"),
      ...undo,
    ],
  );
  expect(await cart.text()).toBe(fixed);
  expect(git(terminal.project, "status", "--porcelain")).toBe(" M cart.js\nAM notes.md\n");
  expect(git(terminal.project, "show", ":notes.md")).toBe("My staged change\n");
  expect(await Bun.file(join(terminal.project, "notes.md")).text()).toBe("My unstaged change\n");
}

async function exportTranscript(terminal: Terminal, page: Page, id: string) {
  await run(
    terminal,
    ["resume", id],
    [
      { expect: "Resumed conversation" },
      { send: "/history\r" },
      { expect: prompt },
      { expect: "Verification · regressed" },
      { send: "/export json journey\r" },
      { expect: "Approve once · export" },
      { send: "y" },
      { expect: "Exported " },
    ],
  );
  const file = await Bun.file(join(terminal.exports, "journey.json")).json();
  const transcript = z
    .object({
      conversationId: z.literal(id),
      entries: z.array(
        z.object({ role: z.string(), text: z.string().min(1), outcome: z.string() }),
      ),
    })
    .parse(file);
  const [question, answer] = transcript.entries;
  expect(question).toMatchObject({ role: "user", text: prompt, outcome: "succeeded" });
  if (answer?.role !== "assistant") throw new Error("Missing local answer.");
  expect(answer.outcome).toBe("succeeded");
  expect(transcript.entries.map((entry) => entry.outcome)).toContain("regressed");
  const list = async () =>
    historyListSchema.parse(await (await page.request.get("/v1/history")).json()).items;
  expect(await list()).toEqual([]);
  await run(
    terminal,
    [],
    [
      { send: "/share-history 1-2\r" },
      { expect: "Approve once · share-history" },
      { send: "y" },
      { expect: "Shared 2 messages · revision 1" },
    ],
  );
  const [shared] = await list();
  if (!shared) throw new Error("Missing shared conversation.");
  const response = await page.request.get(`/v1/history/${shared.exportId}`);
  const { messages } = historyDetailSchema.parse(await response.json());
  expect(messages.map((m) => m.text)).toEqual([prompt, redactHistoryText(answer.text)]);
}

deviceTest(
  "installed CLI streams a local reply, verifies a reviewed fix, catches a regression, resumes and shares only approved history",
  async ({ page, terminal }) => {
    const {
      HARNESS_E2E_CLI,
      HARNESS_TEST_LOCAL_MODEL: model,
      HARNESS_TEST_LOCAL_URL: url,
    } = process.env;
    if (!HARNESS_E2E_CLI || !url || !model)
      throw new Error("Set HARNESS_E2E_CLI, HARNESS_TEST_LOCAL_MODEL and HARNESS_TEST_LOCAL_URL.");
    await checkout(terminal.project);
    await confirm(page, terminal, "Deny");
    expect((await terminal.exec("whoami", terminal.origin)).exit).toBe(1);
    await confirm(page, terminal, "Approve");
    expect((await terminal.setPreference(secondModel, crypto.randomUUID())).exit).toBe(0);
    const account = events(
      await terminal.execProject("account", crypto.randomUUID(), "/status"),
    ).output;
    expect(account).toMatchObject({ model: { id: secondModel, source: "account" } });
    const local = events(
      await terminal.execProject("local", crypto.randomUUID(), "/status"),
    ).output;
    if (local.type !== "status") throw new Error("Missing local status.");
    await run(
      terminal,
      ["--provider", "local", "--model", model, "--base-url", url],
      [
        { send: "/status\r" },
        { expect: model },
        { send: `${prompt}\r` },
        { expect: "Untrusted model output", timeout: 12 },
        { expect: "Complete.", timeout: 12 },
        { send: "/usage\r" },
        { expect: "succeeded" },
      ],
    );
    await testEdits(terminal);
    await exportTranscript(terminal, page, local.conversationId);
    await page.goto("/account/devices");
    await page
      .getByRole("listitem")
      .filter({ hasText: "Harness CLI" })
      .getByRole("button", { name: "Revoke" })
      .click();
    await page.getByRole("dialog").getByRole("button", { name: "Revoke access" }).click();
    await page.getByText("Access revoked.").waitFor();
    const denied = await terminal.execProject("account", crypto.randomUUID(), "/history");
    expect(denied.exit).toBe(1);
    expect(denied.stdout).toBe("");
    expect(denied.stderr).toContain("revoked");
    expect((await terminal.execProject("local", crypto.randomUUID(), "/history")).stdout).toContain(
      prompt,
    );
  },
);
