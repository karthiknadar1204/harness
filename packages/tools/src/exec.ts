import type { Database } from "bun:sqlite";
import { stripVTControlCharacters } from "node:util";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { allowedCommand, filterSecrets } from "@repo/policy";
import { beginRun, finishRun, type ProcessOutput } from "@repo/session";
import { runSandbox, sandboxImage } from "@repo/workspace/sandbox";

type Check = {
  db: Database;
  state: CommandState;
  signal: AbortSignal;
  origin: "run" | "baseline" | "candidate";
  command: string;
  args: string[];
  files: { path: string; text: string }[];
  timeoutMs: number;
  maxOutputBytes: number;
};

export type CheckResult =
  | ProcessOutput
  | {
      id: string;
      kind: "interrupted";
      exitCode: null;
      stdout: string;
      stderr: string;
      durationMs: number;
      signal: null;
    };

function clean(text: string) {
  const plain = stripVTControlCharacters(text)
    .replace(/\r\n?/g, "\n")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) =>
      char === "\n" || char === "\t" ? char : "",
    );
  return filterSecrets(plain);
}

function diagnostic(text: string) {
  return clean(text).replace(/^[ \t]*(?:\d+ \|[^\n]*|\^)[ \t]*\n?/gm, "");
}

function capped(text: string, limit: number) {
  return new TextDecoder().decode(Buffer.from(text).subarray(0, limit), { stream: true });
}

export async function approvedCheck(id: string, input: Check): Promise<CheckResult> {
  const { db, state, origin, signal, timeoutMs, maxOutputBytes, command } = input;
  const args = [...input.args];
  const files = input.files.map(({ path, text }) => ({ path, text }));
  const paths = files.map((file) => file.path);
  const entry = args.at(-1)?.slice(2);
  if (entry && paths.includes(entry)) paths.unshift(...paths.splice(paths.indexOf(entry), 1));
  if (
    command !== "bun" ||
    !allowedCommand(command, args, paths) ||
    (origin !== "run" && args[0] !== "test")
  )
    throw new Error("Only approved Bun commands can run.");
  const pending = beginRun(db, state, {
    id,
    origin,
    command,
    args: args.map(clean),
    timeoutMs,
    maxOutputBytes,
    files: files.map(({ path, text }) => ({ path: clean(path), digest: fingerprint(text) })),
    cwd: "/workspace",
    image: sandboxImage,
  });
  if (pending)
    return {
      id: pending,
      kind: "interrupted",
      exitCode: null,
      stdout: "",
      stderr: `Unfinished command. Inspect /logs ${pending} before retrying.`,
      durationMs: 0,
      signal: null,
    };
  const start = performance.now();
  const output = await runSandbox({ command, args, files, signal, timeoutMs, maxOutputBytes });
  const durationMs = Math.round(performance.now() - start);
  const sanitize = origin === "run" ? clean : diagnostic;
  const stdout = sanitize(output.stdout);
  const stderr = sanitize(output.stderr);
  const truncated = Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > maxOutputBytes;
  const result: ProcessOutput = {
    id,
    kind: truncated ? "output-limit" : output.kind,
    exitCode: truncated ? null : output.exitCode,
    signal: output.signal ?? null,
    durationMs,
    stdout: truncated ? capped(stdout, maxOutputBytes) : stdout,
    stderr: truncated
      ? capped(stderr, Math.max(0, maxOutputBytes - Buffer.byteLength(stdout)))
      : stderr,
  };
  finishRun(db, state.conversationId, result);
  return result;
}

export function executeCheck(input: Check) {
  return approvedCheck(crypto.randomUUID(), input);
}
