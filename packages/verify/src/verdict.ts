import { filterSecrets } from "@repo/policy";

export type Verdict = "fixed" | "passed" | "regressed" | "pre-existing" | "skipped" | "unverified";
export type Failure = { path: string; name: string; diagnostic: string };
type Execution = { kind: string; exitCode: number | null; stderr: string };
type Comparison = { verdict: Verdict; failures: Failure[]; detail: string; fixed?: string[] };

function diagnostic(text: string) {
  return filterSecrets(text)
    .split("\n")
    .filter((line) =>
      /^\s*(?:\w*error:|expected:|received:|actual:|[-+] |at \/workspace\/)/i.test(line),
    )
    .slice(-6)
    .map((line) =>
      line
        .trim()
        .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")
        .slice(0, 140),
    )
    .join(" ")
    .slice(0, 480)
    .toWellFormed();
}

function summary(run: Execution) {
  if (run.kind !== "completed" || (run.exitCode !== 0 && run.exitCode !== 1)) return null;
  const text = run.stderr;
  const totals = text.match(
    /\n\s*(\d+) pass\n(?:\s*(\d+) skip\n)?(?:\s*(\d+) todo\n)?\s*(\d+) fail\n(?:\s*\d+ (?:error|expect\(\) calls)\n)*Ran \d+ tests? across 1 file\. \[[^\n]+\]\s*$/,
  );
  if (!totals) return null;
  const failed = Number(totals[4]);
  const heading = `\n${failed} tests failed:\n`;
  const recap = failed ? text.lastIndexOf(heading) : -1;
  const results = recap === -1 ? text : text.slice(0, recap);
  const failureLines: string[] = [];
  const failures = new Map<string, string>();
  const passed = new Set<string>();
  let start = 0;
  for (const match of results.matchAll(/^\((pass|fail)\) (.+)$/gm)) {
    const name = match[2]?.replace(/ \[[\d.]+(?:ms|s)\]$/, "").trim();
    if (!name || passed.has(name) || failures.has(name)) return null;
    if (match[1] === "pass") passed.add(name);
    else {
      failureLines.push(match[0]);
      failures.set(name, diagnostic(results.slice(start, match.index)));
    }
    start = match.index + match[0].length;
  }
  if (recap !== -1) {
    const repeated = text.slice(recap + heading.length, totals.index).trimEnd();
    if (repeated !== failureLines.join("\n").trimEnd()) return null;
  }
  if (passed.size !== Number(totals[1]) || (run.exitCode === 0) !== (failed === 0)) return null;
  if (failed === 1 && failures.size === 0 && text.includes("# Unhandled error between tests"))
    failures.set("Test file failed to load", diagnostic(text));
  if (failures.size !== failed) return null;
  return { passed, failures, skipped: Boolean(Number(totals[2]) || Number(totals[3])) };
}

function outcome(verdict: Verdict, detail: string): Comparison {
  return { verdict, failures: [], detail };
}

export function compareCheck(path: string, baseline: Execution, candidate: Execution): Comparison {
  const before = summary(baseline);
  const after = summary(candidate);
  if (!before || !after) return outcome("unverified", "Incomplete or inconsistent test results.");
  const failures: Failure[] = [];
  for (const [name, message] of after.failures) {
    if (before.failures.get(name) === message) continue;
    failures.push({
      path,
      name: filterSecrets(name).slice(0, 160).toWellFormed(),
      diagnostic: message,
    });
  }
  if (failures.length) return { verdict: "regressed", detail: "New or changed failure.", failures };
  for (const name of before.passed)
    if (!after.passed.has(name)) return outcome("unverified", "A passing test disappeared.");
  if (before.failures.has("Test file failed to load"))
    return outcome("unverified", "Baseline test file failed to load.");
  if (after.failures.size)
    return outcome("pre-existing", "The same failure was present before editing.");
  if (before.skipped || after.skipped || !after.passed.size)
    return outcome("skipped", "Some tests did not run.");
  for (const name of before.failures.keys())
    if (!after.passed.has(name)) return outcome("unverified", "A failing test disappeared.");
  if (before.failures.size)
    return {
      ...outcome("fixed", "Previously failing tests now pass."),
      fixed: [...before.failures.keys()],
    };
  return outcome("passed", "Passed before and after the change.");
}

export function overall(verdicts: readonly Verdict[]): Verdict {
  for (const value of ["regressed", "unverified", "pre-existing", "skipped", "fixed"] as const)
    if (verdicts.includes(value)) return value;
  return verdicts.length ? "passed" : "skipped";
}
