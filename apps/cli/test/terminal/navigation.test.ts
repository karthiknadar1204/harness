import { expect, test } from "bun:test";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { commandEventsSchema } from "@repo/contracts/events";
import { exit, terminalFixture } from "./pty.ts";

type Terminal = ReturnType<typeof terminalFixture>;
const definition = "export function formatCents(n: number) { return n / 100; }\n";
const caller = 'import { formatCents as show } from "./price";\nexport const total = show(100);\n';

function checkout(t: Terminal) {
  writeFileSync(join(t.repo, "price.ts"), definition);
  writeFileSync(join(t.repo, "receipt.ts"), caller);
}

function exec(t: Terminal, input: string, ...flags: string[]) {
  return t.launch(t.nested, ["exec", "--trust-root", t.repo, ...flags, input], null);
}

function git(t: Terminal, ...args: string[]) {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=Harness", "-c", "user.email=test@example.com", ...args],
    {
      cwd: t.repo,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
    },
  );
  if (!result.success) throw new Error(result.stderr.toString());
}

test("compiled navigation finds an aliased caller, resolves its definition and reports diagnostics offline", () => {
  using t = terminalFixture();
  checkout(t);
  writeFileSync(
    join(t.repo, "other.ts"),
    "function unrelated(formatCents: number) { return formatCents; }",
  );
  writeFileSync(join(t.repo, "bad.ts"), 'export const total: number = "hidden-diagnostic-value";');
  const result = exec(t, "/search --symbol formatCents", "--json");
  expect(result.code).toBe(0);
  const [start, output, finish] = commandEventsSchema.parse(
    result.text
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line)),
  );
  expect(start.command).toBe("search");
  expect(finish.outcome).toBe("success");
  if (output.type !== "message") throw new Error("Expected symbol locations.");
  expect(output.text).toContain("price.ts:1:17");
  expect(output.text).toContain("receipt.ts:2:22");

  const target = exec(t, "/search --definition receipt.ts:2:22");
  expect(target.code).toBe(0);
  expect(target.text).toContain("price.ts:1:17");
  const references = exec(t, "/search --references price.ts:1:17");
  expect(references.code).toBe(0);
  expect(references.text).toContain("receipt.ts:2:22");
  expect(references.text).not.toContain("other.ts");
  const diagnostics = exec(t, "/search --diagnostics bad.ts");
  expect(diagnostics.code).toBe(0);
  expect(diagnostics.text).toContain("TS2322");
  expect(diagnostics.text).not.toContain("hidden-diagnostic-value");
  const map = exec(t, "/context --map Find callers of formatCents");
  expect(map.code).toBe(0);
  expect(map.text).toContain("price.ts");
  expect(map.text).toContain("receipt.ts");
  expect(t.commands()).toEqual([]);
}, 20000);

test("code searches respect file policy and stay separate from conversation search and replay", () => {
  using t = terminalFixture();
  checkout(t);
  writeFileSync(join(t.repo, ".gitignore"), "ignored.ts\n");
  writeFileSync(join(t.repo, "public.ts"), 'const apiKey = "formatCents-private";');
  writeFileSync(join(t.repo, "ignored.ts"), definition);
  writeFileSync(join(t.home, "outside.ts"), definition);
  symlinkSync(join(t.home, "outside.ts"), join(t.repo, "linked.ts"));
  for (const folder of ["node_modules", "private", "generated", ".hidden"]) {
    mkdirSync(join(t.repo, folder));
    writeFileSync(join(t.repo, folder, "excluded.ts"), definition);
  }
  expect(exec(t, "Review my receipt history").code).toBe(3);
  const prior = t.commands();
  const matches = exec(t, "/search --code formatCents");
  expect(matches.code).toBe(0);
  expect(matches.text).toContain("price.ts:1:");
  expect(matches.text).toContain("function formatCents");
  for (const result of [
    matches,
    exec(t, "/search --symbol formatCents"),
    exec(t, "/context --map Find formatCents"),
  ]) {
    expect(result.code).toBe(0);
    expect(result.text).toContain("price.ts");
    expect(result.text).not.toMatch(/ignored\.ts|linked\.ts|excluded\.ts|formatCents-private/);
  }
  expect(exec(t, "/search formatCents").text).toContain("No matching entries.");
  expect(exec(t, "/search receipt").text).toContain("Review my receipt history");
  expect(t.commands()).toEqual(prior);
}, 15000);

test("interactive navigation refreshes a changed source in the same terminal without saving excerpts", () => {
  using t = terminalFixture();
  checkout(t);
  const result = t.interactive(
    t.repo,
    [],
    [
      { send: "/search --symbol formatCents\r" },
      { expect: "price.ts:1:17" },
      { expect: "receipt.ts:2:22" },
      { write: { path: "price.ts", text: `\n\n${definition}` } },
      { send: "/search --symbol formatCents\r" },
      { expect: "price.ts:3:17" },
      { send: "/search --definition receipt.ts:2:22\r" },
      { expect: "price.ts:3:17" },
      { send: "/context --map Find callers of formatCents\r" },
      { expect: "receipt.ts" },
      ...exit,
    ],
  );
  expect(result.code).toBe(0);
  expect(JSON.stringify(t.commands())).not.toMatch(
    /formatCents|price\.ts|receipt\.ts|--map|--symbol/,
  );
}, 15000);

test("reusing a read-only query ID after a branch switch or rename returns the current checkout", () => {
  using t = terminalFixture();
  checkout(t);
  git(t, "add", "price.ts", "receipt.ts");
  git(t, "commit", "-qm", "Original prices");
  const search = () => exec(t, "/search --code function formatCents", "--request-id", "prices");
  expect(search().text).toContain("price.ts:1:");
  git(t, "switch", "-qc", "revised");
  renameSync(join(t.repo, "price.ts"), join(t.repo, "discount.ts"));
  writeFileSync(join(t.repo, "discount.ts"), `\n${definition.replace("100", "200")}`);
  git(t, "add", "-A");
  git(t, "commit", "-qm", "Discounted prices");
  const revised = search();
  expect(revised.text).toContain("discount.ts:2:");
  expect(revised.text).toContain("n / 200");
  expect(revised.text).not.toContain("price.ts");
  git(t, "switch", "-q", "feature/cart");
  const original = search();
  expect(original.text).toContain("price.ts:1:");
  expect(original.text).toContain("n / 100");
  expect(original.text).not.toContain("discount.ts");
  expect(t.commands()).toEqual([]);
}, 15000);
