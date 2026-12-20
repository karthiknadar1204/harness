import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { z } from "zod";
import { activeCommandState } from "./command-state.ts";
import { requireScope } from "./db.ts";
import { immediate } from "./transaction.ts";

const requestSchema = z.strictObject({
  id: z.uuid(),
  conversationId: z.uuid(),
  origin: z.enum(["run", "baseline", "candidate"]),
  command: z.literal("bun"),
  args: z.array(z.string().max(4096)).min(1).max(2),
  files: z
    .array(
      z.strictObject({ path: z.string().max(4096), digest: z.string().regex(/^[a-f0-9]{64}$/) }),
    )
    .max(32),
  cwd: z.literal("/workspace"),
  image: z.string().max(256),
  timeoutMs: z.int().positive().max(60000),
  maxOutputBytes: z.int().positive().max(1048576),
  owner: z.int().positive(),
  started: z.int().positive(),
});
type Request = z.infer<typeof requestSchema>;
const processOutput = z
  .strictObject({
    id: z.uuid(),
    kind: z.enum(["completed", "timeout", "cancelled", "output-limit", "unavailable"]),
    exitCode: z.int().nullable(),
    stdout: z.string(),
    stderr: z.string(),
    durationMs: z.int().nonnegative(),
    signal: z
      .string()
      .regex(/^SIG[A-Z0-9]+$/)
      .nullable(),
  })
  .refine((value) => (value.kind === "completed") === (value.exitCode !== null));
export type ProcessOutput = z.infer<typeof processOutput>;

type Row = {
  id: string;
  request: string;
  digest: string;
  output: string | null;
  output_digest: string | null;
  inspected_at: number | null;
};

export function pendingRun(db: Database, conversationId: string) {
  requireScope(db, "project");
  return (
    db
      .query<{ id: string }, [string]>(
        "SELECT id FROM process_runs WHERE conversation_id=? AND output IS NULL AND inspected_at IS NULL",
      )
      .get(conversationId)?.id ?? null
  );
}

export function beginRun(
  db: Database,
  state: CommandState,
  input: Omit<Request, "owner" | "started" | "conversationId">,
) {
  if (db.inTransaction) throw new Error("Command must be recorded before dispatch.");
  return immediate(db, () => {
    const { conversationId } = state;
    const pending = pendingRun(db, conversationId);
    if (pending) return pending;
    if (state.mode !== "code" || fingerprint(state) !== fingerprint(activeCommandState(db)))
      throw new Error("Return to the approved Code conversation.");
    const request = requestSchema.parse({
      ...input,
      conversationId,
      owner: process.pid,
      started: Date.now(),
    });
    db.run("INSERT INTO process_runs(id,conversation_id,request,digest) VALUES(?,?,?,?)", [
      input.id,
      conversationId,
      JSON.stringify(request),
      fingerprint(request),
    ]);
    return null;
  });
}

function readRequest(row: Row, conversationId: string) {
  const request = requestSchema.parse(JSON.parse(row.request));
  if (
    request.conversationId !== conversationId ||
    request.id !== row.id ||
    row.digest !== fingerprint(request)
  )
    throw new Error("The saved command has changed.");
  return request;
}

export function finishRun(db: Database, conversationId: string, result: ProcessOutput) {
  immediate(db, () => {
    requireScope(db, "project");
    const output = processOutput.parse(result);
    const row = db
      .query<Row, [string, string]>(
        "SELECT * FROM process_runs WHERE id=? AND conversation_id=? AND output IS NULL AND inspected_at IS NULL",
      )
      .get(result.id, conversationId);
    if (!row) throw new Error("No running command.");
    const request = readRequest(row, conversationId);
    if (
      request.owner !== process.pid ||
      Buffer.byteLength(output.stdout) + Buffer.byteLength(output.stderr) > request.maxOutputBytes
    )
      throw new Error("Invalid command result.");
    db.run("UPDATE process_runs SET output=?,output_digest=? WHERE id=?", [
      JSON.stringify(output),
      fingerprint({ request, output }),
      request.id,
    ]);
  });
}

export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function pageText(id: string, body: string, page: number) {
  const pages: string[] = [];
  for (let offset = 0; offset < body.length; ) {
    let end = Math.min(offset + 6600, body.length);
    if (end < body.length && !body.slice(offset, end).isWellFormed()) end--;
    pages.push(body.slice(offset, end));
    offset = end;
  }
  const text = pages[page - 1];
  if (!Number.isSafeInteger(page) || !text) throw new Error("No such log page.");
  const more = page < pages.length ? `\nNext page · /logs ${id} ${page + 1}` : "";
  return `Log ${id} · Page ${page}/${pages.length}\n${text}${more}`;
}

export function readLog(db: Database, conversationId: string, id: string | null, page: number) {
  return immediate(db, () => {
    requireScope(db, "project");
    const row = db
      .query<Row, [string, string | null, string | null]>(
        "SELECT * FROM process_runs WHERE conversation_id=? AND (? IS NULL OR id=?) ORDER BY rowid DESC LIMIT 1",
      )
      .get(conversationId, id, id);
    if (!row) throw new Error("No command log for this conversation.");
    const request = readRequest(row, conversationId);
    const header = [
      `${request.origin} · ${request.cwd} · ${new Date(request.started).toISOString()}`,
      [request.command, ...request.args].join(" "),
    ];
    const details = [
      `Runtime ${request.image} · network disabled`,
      `Limits ${request.timeoutMs} ms · ${request.maxOutputBytes} bytes`,
      ...request.files.map((file) => `${file.digest.slice(0, 12)}  ${JSON.stringify(file.path)}`),
    ];
    if (row.output === null) {
      const running = row.inspected_at === null && alive(request.owner);
      const status = running
        ? "Running. Inspect /logs again when the command finishes."
        : "Interrupted. Outcome unknown. Check the command before approving a retry.";
      const result = pageText(row.id, [status, ...header, ...details].join("\n"), page);
      if (!running && row.inspected_at === null && page === 1)
        db.run("UPDATE process_runs SET inspected_at=? WHERE id=?", [Date.now(), row.id]);
      return result;
    }
    const output = processOutput.parse(JSON.parse(row.output));
    if (output.id !== row.id || row.output_digest !== fingerprint({ request, output }))
      throw new Error("The saved command output has changed.");
    const status = `${output.kind} · exit ${output.exitCode ?? "unknown"} · signal ${output.signal ?? "none"} · ${output.durationMs} ms`;
    return pageText(
      row.id,
      [
        ...header,
        status,
        ...details,
        "Untrusted stdout",
        output.stdout,
        "Untrusted stderr",
        output.stderr,
      ].join("\n"),
      page,
    );
  });
}
