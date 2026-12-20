import type { Database } from "bun:sqlite";
import { fingerprint } from "@repo/contracts/operations";

type Source = { path: string; text: string };
export type FixedCheck = { path: string; name: string };
export type Verification = {
  turnIds: readonly string[];
  verdict: string;
  fixed: readonly FixedCheck[];
  signal: AbortSignal;
  text: string;
  copies: {
    tests: readonly string[];
    baseline: readonly Source[];
    candidate: readonly Source[];
    changed: readonly string[];
    skipped: readonly string[];
  };
};

export function enabled(db: Database) {
  return !!db.query("SELECT 1 FROM learning_settings WHERE id=1 AND enabled=1").get();
}

export function eligible(input: Verification) {
  return (
    input.verdict === "fixed" &&
    !input.signal.aborted &&
    !input.copies.skipped.length &&
    input.fixed.length > 0 &&
    input.fixed.every(({ path }) => input.copies.tests.includes(path)) &&
    input.turnIds.length > 0 &&
    new Set(input.turnIds).size === input.turnIds.length
  );
}

export function taskRevision(input: Verification) {
  return fingerprint({ edits: [...input.turnIds].sort() });
}
