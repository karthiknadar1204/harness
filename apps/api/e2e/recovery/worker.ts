import { writeSync } from "node:fs";
import { connectDatabase } from "@repo/account-db";
import {
  captureGeneration,
  finishGeneration,
  reserveGeneration,
  settleCharge,
} from "@repo/account-db/usage";
import { generationRequestSchema } from "@repo/contracts/generations";
import { localProvider } from "@repo/models/provider";
import { z } from "zod";

const args = z
  .object({
    connection: z.string().url(),
    endpoint: z.string().url(),
    userId: z.string().min(1),
    request: generationRequestSchema,
  })
  .parse(await Bun.stdin.json());
if (!/^\/harness_test_[a-f0-9]{32}$/.test(new URL(args.connection).pathname))
  throw new Error("Recovery requires an isolated test database.");
const db = connectDatabase(args.connection);
const { request, userId } = args;
const provider = localProvider(args.endpoint);
const boundary = process.argv[2];

function interrupt(at: string) {
  if (boundary !== at) return;
  writeSync(1, at);
  process.kill(process.pid, "SIGKILL");
}

const writes = {
  "during-claim": { previous: "generations", next: "operation_attempts" },
  "during-completion": { previous: "operation_attempts", next: "generations" },
  "during-settlement": { previous: "generation_charges", next: "generations" },
} as const;

async function persist<T>(at: keyof typeof writes, run: () => Promise<T>) {
  if (at !== boundary) return run();
  const { previous, next } = writes[at];
  const lock = await db.$client.connect();
  await lock.query("BEGIN");
  await lock.query(`LOCK TABLE ${next} IN SHARE MODE`);
  const operation = run();
  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const waiting = await lock.query(
        `
        SELECT 1 FROM pg_locks pending JOIN pg_locks held USING (pid,database)
        WHERE pending.relation = $1::regclass AND NOT pending.granted
        AND held.relation = $2::regclass AND held.granted
        AND pending.mode = 'RowExclusiveLock' AND held.mode = 'RowExclusiveLock'
        AND pg_backend_pid() = ANY(pg_blocking_pids(pending.pid))`,
        [next, previous],
      );
      if (waiting.rowCount) interrupt(at);
      await Bun.sleep(10);
    }
    throw new Error(`No pending write to ${next} at ${at}.`);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
    await operation;
  }
}

interrupt("before-claim");
const claim = await persist("during-claim", () =>
  reserveGeneration(db, {
    userId,
    request,
    provider: provider.kind,
    pricing: { unit: "USD/token", input: "0", output: "0" },
    reservedUsd: "0.000001",
    requestsPerMinute: 1,
    leaseMs: 60000,
  }),
);
if (claim.kind !== "created") throw new Error(claim.kind);
interrupt("before-dispatch");
let generationId: string | null = null;
for await (const event of provider.stream(request, AbortSignal.timeout(15000))) {
  if (event.type === "error") throw new Error(event.code);
  if (event.type === "start") interrupt("response-headers");
  if (event.type === "provider") {
    generationId = event.generationId;
    if (!(await captureGeneration(db, claim.attempt, generationId)))
      throw new Error("Lost generation lease.");
    interrupt("before-text");
  }
  if (event.type === "text") interrupt("first-text");
  if (event.type !== "finish") continue;
  if (!generationId) throw new Error("Missing generation ID.");
  interrupt("provider-finished");
  const saved = await persist("during-completion", () =>
    finishGeneration(db, claim.attempt, {
      provider: provider.kind,
      status: "succeeded",
      generationId,
      usage: event.usage,
    }),
  );
  if (!saved) throw new Error("Lost completion.");
  interrupt("before-settlement");
  const receipt = {
    userId,
    callId: request.callId,
    chargeId: generationId,
    source: "local",
    provider: provider.kind,
    usage: { ...event.usage, costUsd: "0" },
  };
  const result = await persist("during-settlement", () => settleCharge(db, receipt));
  if (result !== "settled") throw new Error("Missing charge.");
  interrupt("settled");
}
throw new Error("Worker passed its interruption boundary.");
