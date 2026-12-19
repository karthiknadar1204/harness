import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandboxImage } from "@repo/workspace/sandbox";
import { exit, terminalFixture } from "./pty.ts";

type Terminal = ReturnType<typeof terminalFixture>;
type Actions = Parameters<Terminal["interactive"]>[2];

const installed =
  Boolean(Bun.which("docker")) &&
  Bun.spawnSync(
    ["docker", "--host=unix:///var/run/docker.sock", "image", "inspect", sandboxImage],
    { stdin: "ignore", timeout: 5000 },
  ).success;

const check = `import { test, expect } from "bun:test";
import { amount } from "./amount.ts";
test("receipt amount",()=>{
  console.log("x".repeat(6900));
  console.log("last diagnostic");
  expect(amount).toBe(2);
});
`;

function interactive(t: Terminal, actions: Actions) {
  expect(t.interactive(t.repo, [], [...actions, ...exit]).code).toBe(0);
}

function exec(t: Terminal, input: string) {
  return t.launch(t.repo, ["exec", "--trust-root", t.repo, input], null);
}

function edit(t: Terminal, from: number, to: number) {
  interactive(t, [
    { send: `/edit amount.ts "${from}" "${to}"\r` },
    { expect: "Approve once · patch" },
    { send: "y" },
    { expect: "Applied" },
  ]);
  const turn = exec(t, "/diff").text.match(/^Turn ([\da-f-]+)/)?.[1];
  if (!turn) throw new Error("No applied turn.");
  return turn;
}

function setup(t: Terminal) {
  writeFileSync(join(t.repo, "amount.ts"), "export const amount=1;\n");
  writeFileSync(join(t.repo, "amount.test.ts"), check);
  expect(exec(t, "/mode code").code).toBe(0);
  return edit(t, 1, 2);
}

const review = [
  { expect: "Review action" },
  { expect: "Network    disabled" },
  { expect: 'Changed    "amount.ts"' },
  { expect: "bun test ./amount.test.ts" },
  { expect: "Approve once · verify" },
];

test("verification requires interactive approval and rechecks test inputs after review", () => {
  using t = terminalFixture();
  const turn = setup(t);
  const request = `/verify ${turn} ./amount.test.ts`;
  const denied = exec(t, request);
  expect(denied.code).toBe(1);
  expect(denied.text).toContain("interactive terminal");
  expect(exec(t, "/report").code).toBe(1);
  interactive(t, [
    { send: `${request}\r` },
    { expect: `Turn       ${turn}` },
    ...review,
    { send: "n" },
    { expect: "Verification denied" },
  ]);
  expect(exec(t, `/report ${turn}`).text).toContain("Verification · skipped");
  const revised = check.replace("toBe(2)", "toBe(3)");
  interactive(t, [
    { send: "/verify amount.test.ts\r" },
    ...review,
    { write: { path: "amount.test.ts", text: revised } },
    { send: "y" },
    { expect: "Verification · unverified" },
  ]);
  expect(readFileSync(join(t.repo, "amount.test.ts"), "utf8")).toBe(revised);
  expect(exec(t, "/report").text).toContain("inputs changed");
  expect(exec(t, "/logs").code).toBe(1);
  expect(exec(t, `/report ${turn} 1`).code).toBe(1);
  expect(exec(t, `/logs ${turn} 0`).code).toBe(1);
}, 15000);

test.skipIf(!installed)(
  "verification compares actual Bun runs and persists scoped reports and paged logs across restarts",
  () => {
    using t = terminalFixture();
    const fixed = setup(t);
    interactive(t, [
      { send: `/verify ${fixed} amount.test.ts\r` },
      ...review,
      { send: "y" },
      { expect: "Verification · fixed" },
    ]);
    const report = exec(t, "/report");
    expect(report.code).toBe(0);
    expect(report.text).toContain("Original  exit 1");
    expect(report.text).toContain("Edited    exit 0");
    const [original, edited] = Array.from(
      report.text.matchAll(/\/logs ([\da-f-]+)/g),
      (match) => match[1],
    );
    if (!original || !edited) throw new Error("Missing command IDs.");
    expect(original).not.toBe(edited);
    const first = exec(t, `/logs ${edited} 1`);
    expect(first.code).toBe(0);
    expect(first.text).toContain("candidate");
    expect(first.text).toContain(`/logs ${edited} 2`);
    expect(exec(t, "/logs")).toEqual(first);
    expect(exec(t, `/logs ${original}`).text).toContain("baseline");
    interactive(t, [
      { send: `/logs ${edited} 2\r` },
      { expect: "last diagnostic" },
      { send: `/report ${fixed}\r` },
      { expect: "Verification · fixed" },
    ]);
    const regression = edit(t, 2, 3);
    interactive(t, [
      { send: "/verify\r" },
      ...review,
      { send: "y" },
      { expect: "Verification · regressed" },
    ]);
    expect(exec(t, `/report ${fixed}`)).toEqual(report);
    const latest = exec(t, "/report");
    expect(latest.text).toContain(regression);
    expect(latest.text).toContain("receipt amount");
    expect(readFileSync(join(t.repo, "amount.ts"), "utf8")).toBe("export const amount=3;\n");
    expect(readFileSync(join(t.repo, "amount.test.ts"), "utf8")).toBe(check);
    expect(exec(t, "/new").code).toBe(0);
    for (const input of ["/logs", "/report", `/logs ${original}`, `/report ${fixed}`])
      expect(exec(t, input).code).toBe(1);
  },
  20000,
);
