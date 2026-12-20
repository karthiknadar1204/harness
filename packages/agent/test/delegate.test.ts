import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRetrieval } from "@repo/context";
import { modelIdSchema } from "@repo/contracts/models";
import { fingerprint, operationKeySchema } from "@repo/contracts/operations";
import { bundledCatalogue } from "@repo/models/catalogue";
import { localProvider } from "@repo/models/provider";
import {
  contextHistory,
  conversationHistory,
  lastContext,
  listUsage,
  openJournal,
  readCommandState,
  unfinishedOperations,
} from "@repo/session";
import { sourceStatus } from "@repo/tools";
import { workspaceIdentity } from "@repo/workspace";
import { inferenceBudget, limits } from "../src/limits.ts";
import { runContext } from "../src/loop.ts";

const questions =
  "/delegate price.ts:1-1 What divisor converts cents to dollars? | fee.ts:1-1 How much is the delivery fee?";
const endpoint = process.env.HARNESS_TEST_LOCAL_URL;
const local = process.env.HARNESS_TEST_LOCAL_MODEL;

async function project() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-delegate-")));
  const root = join(home, "shop");
  mkdirSync(root);
  writeFileSync(
    join(root, "price.ts"),
    "export function dollars(cents:number) {return cents / 100;}\n",
  );
  writeFileSync(join(root, "fee.ts"), "export const deliveryFee = 499;\n");
  const scope = {
    kind: "project",
    profile: "default",
    account: null,
    worktreeId: fingerprint(root),
  } as const;
  const db = await openJournal({ stateDir: join(home, "journal"), root, scope });
  const state = readCommandState(db);
  const workspace = { root, identity: workspaceIdentity(root), protectedRoots: [] };
  const destination = endpoint ?? "http://127.0.0.1:1";
  const modelId = modelIdSchema.parse(local ?? "local/investigator");
  const input = {
    db,
    scope,
    state,
    workspace,
    modelId,
    explicit: modelId,
    selection: null,
    localWindow: 12288,
    context: {
      catalogue: bundledCatalogue(),
      access: { kind: "local" },
      profileModel: null,
      source: "bundled",
    },
    destination,
    provider: localProvider(destination),
    cwd: root,
    retrieval: createRetrieval(workspace),
    key: operationKeySchema.parse("pair"),
    prompt: questions,
    signal: AbortSignal.timeout(60000),
    budget: inferenceBudget(),
  } satisfies Parameters<typeof runContext>[0];
  const snapshot = () => readdirSync(root).map((path) => [path, sourceStatus(workspace, path)]);
  return {
    root,
    db,
    input,
    snapshot,
    usage: () => listUsage(db, state.conversationId),
    [Symbol.dispose]() {
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("the whole pair is checked before dispatch, including the second source and the shared limits", async () => {
  using p = await project();
  const before = p.snapshot();
  const { input } = p;
  const denied = async (
    prompt: string,
    budget: ReturnType<typeof inferenceBudget>,
    localWindow: number,
    code: string,
  ) => {
    const key = operationKeySchema.parse(crypto.randomUUID());
    const call = () => Array.fromAsync(runContext({ ...input, prompt, budget, localWindow, key }));
    const first = await call();
    expect(first.at(-1)).toMatchObject({ type: "error", code });
    expect(await call()).toEqual(first);
  };
  await denied(`${questions} | third.ts More`, inferenceBudget(), 12288, "denied");
  await denied(questions.replace("fee.ts", "missing.ts"), inferenceBudget(), 12288, "denied");
  await denied(questions, inferenceBudget(), 2048, "context_limit");
  await denied(questions, { ...inferenceBudget(), steps: limits.steps - 1 }, 12288, "limit");
  await denied(questions, { ...inferenceBudget(), actions: limits.actions - 1 }, 12288, "limit");
  await denied(questions, { ...inferenceBudget(), bytes: limits.outputBytes - 1 }, 12288, "limit");
  await denied(questions, { ...inferenceBudget(), spent: limits.usd + 1 }, 12288, "limit");
  const events = await Array.fromAsync(runContext({ ...input, signal: AbortSignal.abort() }));
  expect(events.at(-1)).toMatchObject({ type: "error", code: "cancelled" });
  expect(unfinishedOperations(p.db, input.state.conversationId)).toEqual([]);
  expect(p.usage()).toEqual([]);
  expect(p.snapshot()).toEqual(before);
});

if (endpoint && local) {
  test("two live child calls share the budget, preserve the checkout and replay once with current evidence", async () => {
    using p = await project();
    const { input, db } = p;
    const before = p.snapshot();
    const events = await Array.fromAsync(runContext(input));
    expect(events.at(-1)).toMatchObject({ type: "finish" });
    expect(input.budget.steps).toBe(2);
    expect(input.budget.actions).toBe(2);
    expect(input.budget.bytes).toBeLessThanOrEqual(limits.outputBytes);
    const { conversationId } = input.state;
    const run = lastContext(db, conversationId);
    if (!run) throw new Error("Missing investigation receipt.");
    expect(run.steps).toHaveLength(2);
    expect(run.steps.reduce((n, s) => n + (s.budget?.window ?? 0), 0)).toBe(input.localWindow);
    expect(run.steps.reduce((n, s) => n + (s.budget?.output ?? 0), 0)).toBe(limits.outputTokens);
    expect(run.result?.files.map((f) => f.path)).toEqual(["price.ts", "fee.ts"]);
    expect(run.result?.edits).toBeUndefined();
    expect(
      contextHistory(db, { conversationId, connection: "local", destination: input.destination }),
    ).toEqual([]);
    expect(conversationHistory(db, conversationId).at(-1)?.text).toContain("Investigation 2");
    expect(await Array.fromAsync(runContext(input))).toEqual(events);
    expect(p.usage()).toHaveLength(2);
    expect(p.snapshot()).toEqual(before);
    writeFileSync(join(p.root, "fee.ts"), "export const deliveryFee = 999;\n");
    const stale = await Array.fromAsync(runContext(input));
    expect(stale.at(-1)).toMatchObject({ type: "error", code: "stale" });
    expect(p.usage()).toHaveLength(2);
  }, 70000);

  test("cancelling an in-flight parent settles both child leases and leaves the checkout untouched", async () => {
    using p = await project();
    const before = p.snapshot();
    const abort = new AbortController();
    const input = { ...p.input, signal: abort.signal };
    const pending = Array.fromAsync(runContext(input));
    const deadline = performance.now() + 5000;
    while (p.usage().length < 2 && performance.now() < deadline) await Bun.sleep(5);
    const active = p.usage().map((row) => row.status);
    abort.abort("cancel");
    const events = await pending;
    expect(active).toEqual(["running", "running"]);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "cancelled" });
    expect(p.usage().map((row) => row.status)).toEqual(["cancelled", "cancelled"]);
    expect(unfinishedOperations(p.db, input.state.conversationId)).toEqual([]);
    expect(p.snapshot()).toEqual(before);
  }, 15000);
}
