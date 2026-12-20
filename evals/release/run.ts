import { strict as assert } from "node:assert";
import { createHash, verify } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { arch, cpus, platform } from "node:os";
import { version } from "../../apps/cli/package.json";
import { ProviderUnavailable } from "../context/provider.ts";
import { evaluate } from "../context/run.ts";
import { suites } from "./suites.ts";

const directory = "dist/system";
const binary = process.env.HARNESS_E2E_CLI;
assert(binary && process.env.TEST_DATABASE_URL, "Use bun run test:system.");
const manifest = readFileSync(`${directory}/SHA256SUMS`);
const publicKey = readFileSync(`${directory}/test.pem`);
const signature = readFileSync(`${directory}/SHA256SUMS.sig`);
assert(verify("sha256", manifest, publicKey, signature), "Invalid test signature.");
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const asset = `harness-${version}-${platform()}-${arch()}.tar.gz`;
const archiveSha256 = sha256(`dist/release/${asset}`);
assert(manifest.toString().split("\n").includes(`${archiveSha256}  ${asset}`));
const git = Bun.spawnSync(["git", "rev-parse", "HEAD"]);
assert(git.success);

async function check(suite: (typeof suites)[number]) {
  const args = ["test", ...suite.files.map((file) => `./${file}`), "--timeout", "30000"];
  const started = performance.now();
  const child = Bun.spawn([process.execPath, ...args], {
    env: { ...process.env, NO_COLOR: "1", HARNESS_REQUIRE_SANDBOX: "1" },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    timeout: 240000,
  });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  const text = stdout + stderr;
  const count = (type: string) =>
    Number(text.match(new RegExp(`^\\s*(\\d+) ${type}$`, "m"))?.[1] ?? 0);
  const passed = count("pass"),
    failed = count("fail"),
    skipped = count("skip");
  const result =
    exit !== 0 || failed ? "failed" : skipped || passed < suite.minimum ? "incomplete" : "passed";
  const assertions = count("expect\\(\\) calls");
  console.log(
    `${suite.name} · ${result} · ${passed} passed · ${failed} failed · ${skipped} skipped`,
  );
  if (result !== "passed") console.error(text);
  return {
    name: suite.name,
    result,
    command: `bun ${args.join(" ")}`,
    exit,
    passed,
    failed,
    skipped,
    assertions,
    elapsedMs: performance.now() - started,
  };
}

const checks: Awaited<ReturnType<typeof check>>[] = [];
const report = {
  commit: git.stdout.toString().trim(),
  timestamp: new Date().toISOString(),
  candidate: {
    asset,
    archiveSha256,
    executableSha256: sha256(binary),
    signature: "ephemeral test key",
  },
  environment: { platform: platform(), arch: arch(), cores: cpus().length, bun: Bun.version },
  checks,
  context: "skipped",
  decision: "blocked",
  blocked: [] as string[],
};
const publish = () => Bun.write(`${directory}/report.json`, `${JSON.stringify(report, null, 2)}\n`);
await publish();
for (const suite of suites) {
  const result = await check(suite);
  checks.push(result);
  if (result.result !== "passed") report.blocked.push(suite.name);
  await publish();
}
try {
  const comparison = await evaluate();
  await Bun.write(`${directory}/context.json`, `${JSON.stringify(comparison, null, 2)}\n`);
  report.blocked.push(...comparison.blocked);
  report.context = comparison.blocked.length ? "regression" : "passed";
  for (const row of comparison.results)
    console.log(
      `${row.method} · ${row.verified}/${row.trials} verified · ${row.regressions} regressions · ${row.inputTokens.median} median input tokens`,
    );
} catch (error) {
  report.context = error instanceof ProviderUnavailable ? "provider unavailable" : "failed";
  report.blocked.push(`context evaluation ${report.context}`);
  console.error(error);
}
if (sha256(binary) !== report.candidate.executableSha256)
  report.blocked.push("installed binary changed");
if (!report.blocked.length) report.decision = "passed";
await publish();
const verdict = ["Release decision", report.decision, ...report.blocked].join(" · ");
console.log(verdict);
const summary = process.env.GITHUB_STEP_SUMMARY;
if (summary)
  appendFileSync(
    summary,
    `## ${verdict}\n\nReview the system-evidence artifact for the signed archive, tests and paired edit outcomes.\n`,
  );
if (report.context === "regression" && process.env.GITHUB_ACTIONS)
  console.log(`::warning::${verdict}`);
if (
  checks.some((check) => check.result !== "passed") ||
  !["regression", "passed"].includes(report.context) ||
  report.blocked.includes("installed binary changed")
)
  process.exitCode = 1;
