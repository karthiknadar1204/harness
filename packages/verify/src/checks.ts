import type { Database } from "bun:sqlite";
import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";
import { type FixedCheck, saveVerification } from "@repo/learning";
import { decide } from "@repo/policy";
import { pendingRun, readCommandState, readEdit, recordDecision } from "@repo/session";
import { executeCheck, registry, type ToolWorkspace } from "@repo/tools";
import { sandboxImage } from "@repo/workspace/sandbox";
import { prepareCopies } from "./baseline.ts";
import { CopyError, type Source } from "./candidate.ts";
import { install } from "./install.ts";
import { compareCheck, type Failure, overall, type Verdict } from "./verdict.ts";

export type VerificationContext = {
  db: Database;
  state: CommandState;
  workspace: ToolWorkspace;
  signal: AbortSignal;
};
type Copies = ReturnType<typeof prepareCopies>;
type Choice = "approve" | "deny" | "cancel";
export type VerificationResult = {
  verdict: Verdict;
  text: string;
  failures: Failure[];
  changed: string[];
  learning?: "proposed";
};
const timeLimit = 90_000;
const { timeoutMs, limitBytes: maxOutputBytes } = registry.run;
const focusedScope = "Scope · Matching tests and independent checks only.";

function display(copies: Copies, ids: readonly string[]) {
  const inputs = new Set([...copies.baseline, ...copies.candidate].map((file) => file.path));
  return [
    "Verify the original and edited files in separate read-only containers.",
    "Use the same original tests and dependencies on both copies.",
    ...(copies.focused ? [focusedScope] : []),
    ...ids.map((id) => `Turn       ${id}`),
    ...copies.changed.map((path) => `Changed    ${JSON.stringify(path)}`),
    ...copies.packages.map((pkg) => `Separate approval required for ${pkg.name}@${pkg.version}.`),
    `Runtime    ${sandboxImage}`,
    `Limits     ${timeoutMs / 1000}s and ${maxOutputBytes} bytes per run, ${timeLimit / 1000}s total`,
    ...copies.tests.map((path) => `Run twice  bun test ./${path}`),
    ...Array.from(inputs, (path) => `Input      ${JSON.stringify(path)}`),
    ...copies.skipped.map((reason) => `Skipped    ${reason}`),
  ];
}

function authorized(
  context: VerificationContext,
  ids: readonly string[],
  selection: string | null,
  independent: readonly Source[],
) {
  const { db, state, workspace } = context;
  const { conversationId } = state;
  if (
    !workspace.identity ||
    decide(state.mode, "execute", false) !== "approve" ||
    fingerprint(readCommandState(db)) !== fingerprint(state)
  )
    throw new CopyError("Use /mode code in the original conversation.");
  if (pendingRun(db, conversationId))
    throw new CopyError("Unfinished command. Inspect /logs before verifying.");
  if (readEdit(db, conversationId, null, "pending"))
    throw new CopyError("Unfinished edit. Review /resume before verifying.");
  const turns = ids.map((id) => {
    const turn = readEdit(db, conversationId, id, "turn");
    if (!turn) throw new CopyError("No matching edit in this conversation.");
    return turn;
  });
  return prepareCopies(workspace, turns, selection, independent);
}

function receipt(run: Awaited<ReturnType<typeof executeCheck>>) {
  const status = run.kind === "completed" ? `exit ${run.exitCode}` : run.kind;
  return `${status} · ${run.durationMs} ms · /logs ${run.id}`;
}

async function runChecks(
  context: VerificationContext,
  copies: Copies,
  notes: string[],
  fixed: FixedCheck[],
) {
  const { db, state } = context;
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeLimit)]);
  const outcomes: Verdict[] = copies.skipped.length ? ["skipped"] : [];
  const failures: Failure[] = [];
  for (const path of copies.tests) {
    const run = (origin: "baseline" | "candidate") =>
      executeCheck({
        db,
        state,
        signal,
        origin,
        command: "bun",
        args: ["test", `./${path}`],
        files: copies[origin],
        timeoutMs,
        maxOutputBytes,
      });
    signal.throwIfAborted();
    notes.push(`bun test ./${path}`);
    const baseline = await run("baseline");
    notes.push(`  Original  ${receipt(baseline)}`);
    if (baseline.kind !== "completed") return { verdict: "unverified" as const, failures: [] };
    signal.throwIfAborted();
    const candidate = await run("candidate");
    notes.push(`  Edited    ${receipt(candidate)}`);
    if (candidate.kind !== "completed") return { verdict: "unverified" as const, failures: [] };
    const result = compareCheck(path, baseline, candidate);
    for (const name of result.fixed ?? []) fixed.push({ path, name });
    notes.push(`  ${result.verdict} · ${result.detail}`);
    outcomes.push(result.verdict);
    failures.push(...result.failures);
  }
  return { verdict: overall(outcomes), failures };
}

export function prepareVerification(
  context: VerificationContext,
  turnIds: readonly string[],
  selection: string | null,
  independent: readonly Source[],
) {
  const { db, workspace, signal, state } = context;
  const ids = [...turnIds];
  if (!ids[0] || ids.length > 3) throw new CopyError("Select an applied edit to verify.");
  const snapshot = () => authorized(context, ids, selection, independent);
  const copies = snapshot();
  const review = {
    tool: "verify",
    root: workspace.root,
    cwd: "/workspace",
    network: false,
    lines: display(copies, ids),
  } as const;
  const download = copies.packages.length
    ? ({
        tool: "install",
        root: workspace.root,
        cwd: "Temporary verification copies",
        network: true,
        lines: [
          "Download dependency files from https://registry.npmjs.org.",
          "Only these names and versions are requested. No scripts or checkout writes.",
          ...copies.packages.map((pkg) => `${pkg.name}@${pkg.version}  ${pkg.integrity}`),
        ],
      } as const)
    : null;
  const digest = fingerprint({ review, download, ids, copies });
  const id = crypto.randomUUID();
  let settled = false;
  async function respond(choice: Choice, installation?: Choice): Promise<VerificationResult> {
    if (settled) throw new CopyError("This verification was already reviewed.");
    settled = true;
    const { changed } = copies;
    const fixed: FixedCheck[] = [];
    const notes = [
      `Turn ${ids.join(" + ")}`,
      `Changed files · ${changed.map((path) => JSON.stringify(path)).join(", ")}`,
      ...(copies.focused ? [focusedScope] : []),
    ];
    const save = (verdict: Verdict, reason: string, failures: Failure[]) => {
      const lines = [
        `Verification · ${verdict}`,
        reason,
        ...notes,
        ...copies.skipped.map((note) => `Skipped · ${note}`),
      ];
      if (failures.length)
        lines.push(
          ...failures.slice(0, 3).map((failure) => `Failed · ${JSON.stringify(failure.name)}`),
        );
      const report = lines.join("\n");
      const text =
        report.length <= 8192
          ? report
          : `${report.slice(0, 8100).toWellFormed()}\n… Report truncated. Inspect /logs.`;
      const review = saveVerification(db, state, {
        turnIds: ids,
        signal,
        verdict,
        text,
        fixed,
        copies,
      });
      return { text, verdict, failures, changed, ...review };
    };
    if (!copies.tests.length)
      return save("skipped", "No runnable tests found in the selected inputs.", []);
    const decision = recordDecision(db, () => ({
      id,
      state,
      digest,
      tool: "run",
      decision:
        signal.aborted || choice === "cancel"
          ? "cancelled"
          : choice !== "approve"
            ? "denied"
            : digest !== fingerprint({ review, download, ids, copies })
              ? "changed"
              : "approved",
    }));
    if (decision !== "approved")
      return save("skipped", `Verification ${decision}. No checks started.`, []);
    const matches = () => fingerprint({ review, download, ids, copies: snapshot() }) === digest;
    try {
      if (!matches())
        return save("unverified", "The approved inputs changed. Review /diff and retry.", []);
      let prepared = copies;
      if (download) {
        const grant = recordDecision(db, () => ({
          id: crypto.randomUUID(),
          state,
          digest: fingerprint({ id, digest, download }),
          tool: "run",
          decision:
            signal.aborted || installation === "cancel"
              ? "cancelled"
              : installation === "approve"
                ? "approved"
                : "denied",
        }));
        if (grant !== "approved")
          return save("skipped", "Installation declined. No downloads or checks started.", []);
        const dependencies = await install(copies.packages, signal);
        prepared = {
          ...copies,
          baseline: [...copies.baseline, ...dependencies],
          candidate: [...copies.candidate, ...dependencies],
        };
        for (const files of [prepared.baseline, prepared.candidate]) {
          if (
            files.length > 32 ||
            files.reduce((n, file) => n + Buffer.byteLength(file.text), 0) > 1024 * 1024
          )
            return save("skipped", "The installed files exceed the sandbox limits.", []);
        }
        if (!matches()) return save("unverified", "The approved inputs changed during setup.", []);
        notes.push(...copies.packages.map((pkg) => `Dependency · ${pkg.name}@${pkg.version}`));
      }
      const result = await runChecks(context, prepared, notes, fixed);
      if (!matches())
        return save("unverified", "The checkout or Git index changed during verification.", []);
      if (signal.aborted) return save("unverified", "Verification cancelled.", []);
      const reason =
        result.verdict === "unverified"
          ? "Some checks could not be evaluated. Inspect /logs before retrying."
          : "Compared the selected checks with the original tests. Results cover only these checks.";
      return save(result.verdict, reason, result.failures);
    } catch (error) {
      const reason = signal.aborted
        ? "Verification cancelled."
        : error instanceof CopyError
          ? error.message
          : "Could not confirm the checks or checkout. Review /logs and /diff.";
      return save("unverified", reason, []);
    }
  }
  return { id, review, download, respond, runnable: copies.tests.length > 0 };
}
