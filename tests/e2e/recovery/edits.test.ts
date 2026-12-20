import { expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { exit } from "../../../apps/cli/test/terminal/pty.ts";
import {
  openJournal,
  pendingReviews,
  readCommandState,
  readEdit,
} from "../../../packages/session/src/index.ts";
import { journal, terminal } from "./project.ts";

test("SIGKILL at edit review, patch completion and undo preserves staged and uncommitted changes", async () => {
  using t = terminal();
  const cart = join(t.repo, "cart.ts");
  const index = join(t.repo, ".git/index");
  const original = "export const subtotal = (x:number,y:number) => x+y;\n";
  const dirty = original + "export const tax = 0.05;\n";
  writeFileSync(cart, original);
  const git = Bun.spawnSync(["git", "add", "cart.ts"], {
    cwd: t.repo,
    env: {
      PATH: process.env.PATH,
      HOME: t.home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: devNull,
    },
  });
  expect(git.exitCode).toBe(0);
  const staged = readFileSync(index);
  writeFileSync(cart, dirty);
  const options = await journal(t);
  const change = [{ send: '/edit cart.ts "x+y" "x*y"\r' }, { expect: "Approve once · patch" }];
  const kill = { signal: "SIGKILL" } as const;
  const stopped = t.interactive(
    t.repo,
    [],
    [{ send: "/mode code\r" }, { expect: "Mode set to Code." }, ...change, kill],
  );
  expect(stopped.code).toBe(137);
  using db = await openJournal(options);
  const { conversationId } = readCommandState(db);
  const resume = ["resume", conversationId];
  const [review] = pendingReviews(db, conversationId);
  if (!review) throw new Error("Interrupted review missing");
  expect(review.running).toBe(false);
  expect(readEdit(db, conversationId, null, "turn")).toBeNull();
  expect(readFileSync(cart, "utf8")).toBe(dirty);
  const applied = t.interactive(t.repo, resume, [
    { expect: "No approval carried over" },
    { send: "/dismiss " + review.id + "\r" },
    { expect: "Interrupted approval dismissed." },
    ...change,
    { send: "y" },
    { expect: "Applied · Turn" },
    kill,
  ]);
  expect(applied.code).toBe(137);
  expect(pendingReviews(db, conversationId)).toEqual([]);
  const checkpoint = readEdit(db, conversationId, null, "turn");
  if (!checkpoint) throw new Error("Missing completed patch");
  expect(checkpoint.completed).toEqual(["cart.ts"]);
  expect(readFileSync(cart, "utf8")).toBe(dirty.replace("x+y", "x*y"));
  expect(readFileSync(index)).toEqual(staged);
  const undo = { send: "/undo " + checkpoint.action.id + "\r" };
  const undone = t.interactive(t.repo, resume, [
    { send: "/resume\r" },
    { expect: "No pending edits." },
    undo,
    { expect: "Approve once · patch" },
    { send: "y" },
    { expect: "Undone · Turn" },
    kill,
  ]);
  expect(undone.code).toBe(137);
  expect(readEdit(db, conversationId, checkpoint.action.id, "turn")?.undone).toEqual(["cart.ts"]);
  const restart = t.interactive(t.repo, resume, [undo, { expect: "Already undone" }, ...exit]);
  expect(restart.code).toBe(0);
  expect(restart.text).not.toContain("Approve once");
  expect(db.query("SELECT count(*) AS n FROM edit_results").get()).toEqual({ n: 2 });
  expect(readdirSync(t.repo).sort()).toEqual([".git", "apps", "cart.ts"]);
  expect(readFileSync(index)).toEqual(staged);
  expect(readFileSync(cart, "utf8")).toBe(dirty);
  expect(JSON.stringify(t.commands())).not.toContain("x*y");
}, 20000);
