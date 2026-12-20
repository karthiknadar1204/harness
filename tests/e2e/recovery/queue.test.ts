import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createSubmission } from "../../../packages/agent/src/identity.ts";
import { maxPromptLength } from "../../../packages/contracts/src/operations.ts";
import { bundledCatalogue } from "../../../packages/models/src/catalogue/index.ts";
import { openJournal, submitTurn } from "../../../packages/session/src/index.ts";
import { opened } from "./opened.ts";
import { binary, journal, terminal } from "./project.ts";

type Terminal = ReturnType<typeof terminal>;
const requestId = "receipt-total";

function queue(t: Terminal, prompt: string, stdout: number | "pipe") {
  return Bun.spawn([binary, "queue", "--trust-root", t.repo, "--request-id", requestId], {
    env: { HOME: t.home, PATH: process.env.PATH },
    cwd: t.repo,
    stdin: Buffer.from(prompt),
    stdout,
    stderr: "pipe",
    timeout: 12000,
  });
}

async function receipt(t: Terminal, prompt: string) {
  const child = queue(t, prompt, "pipe");
  if (!(child.stdout instanceof ReadableStream)) throw new Error("Expected a receipt stream");
  const [code, output, error] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  expect(error).toBe("");
  expect(code).toBe(0);
  return JSON.parse(output);
}

function blockedOutput(home: string) {
  const path = join(home, "receipt");
  expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
  const reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  const filler = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
  try {
    const buffer = Buffer.alloc(4096);
    while (true) writeSync(filler, buffer);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EAGAIN")) throw error;
  } finally {
    closeSync(filler);
  }
  const writer = openSync(path, constants.O_WRONLY);
  return {
    writer,
    [Symbol.dispose]() {
      closeSync(writer);
      closeSync(reader);
    },
  };
}

async function interrupt(child: ReturnType<typeof queue>, reached: () => boolean) {
  const deadline = performance.now() + 8000;
  try {
    while (!reached()) {
      if (child.exitCode !== null || performance.now() >= deadline)
        throw new Error("Queue process did not reach the interruption point.");
      await Bun.sleep(10);
    }
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  expect(child.signalCode).toBe("SIGKILL");
  expect(await child.stderr.text()).toBe("");
}

function expectTurnCount(db: Database, expected: number) {
  for (const table of ["conversations", "turns", "operations", "events", "model_events"]) {
    const row = db.query(`SELECT count(*) AS total FROM ${table}`).get();
    expect(row, table).toEqual({ total: expected });
  }
}

test("killing queue before and after a durable claim recovers the original receipt exactly once", async () => {
  using t = terminal();
  using db = await openJournal(await journal(t));
  const prompt = "Inspect the cart subtotal.";
  using output = blockedOutput(t.home);
  db.exec("BEGIN IMMEDIATE");
  try {
    const child = queue(t, prompt, output.writer);
    await interrupt(child, () => opened(child.pid, db.filename));
  } finally {
    db.exec("ROLLBACK");
  }
  expectTurnCount(db, 0);
  const operation = db.query<{ id: string }, [string]>(
    "SELECT id FROM operations WHERE request_key=? AND status='claimed'",
  );
  await interrupt(queue(t, prompt, output.writer), () => operation.get(requestId) !== null);
  const claimed = operation.get(requestId);
  if (!claimed) throw new Error("Claim disappeared after SIGKILL");
  const [first, second] = await Promise.all([receipt(t, prompt), receipt(t, prompt)]);
  expect(first).toMatchObject({
    requestId,
    operationId: claimed.id,
    status: "claimed",
    replayed: true,
  });
  expect(second).toEqual(first);
  expectTurnCount(db, 1);
  expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
}, 30000);

test("SQLite disk full rolls back a turn and the CLI can submit the same key after space returns", async () => {
  using t = terminal();
  const options = await journal(t);
  const models = {
    scope: options.scope,
    catalogue: bundledCatalogue(),
    allowedModels: null,
    profile: null,
    account: null,
  };
  const prompt = "x".repeat(maxPromptLength);
  const input = createSubmission({
    requestId,
    intent: { mode: "ask", prompt, conversationId: null, taskId: null },
  });
  {
    using db = await openJournal(options);
    const pages = db.query<{ page_count: number }, []>("PRAGMA page_count").get();
    if (!pages) throw new Error("Missing page count");
    db.exec("PRAGMA max_page_count=" + pages.page_count);
    expect(() => submitTurn(db, models, input)).toThrow(/database or disk is full/i);
    expect(db.inTransaction).toBe(false);
    expectTurnCount(db, 0);
  }
  expect(await receipt(t, prompt)).toMatchObject({ requestId, status: "claimed", replayed: false });
  using reopened = await openJournal(options);
  expectTurnCount(reopened, 1);
  expect(reopened.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
}, 15000);
