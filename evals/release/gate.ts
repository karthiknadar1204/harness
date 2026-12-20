import { strict as assert } from "node:assert";
import { createHash, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { version } from "../../apps/cli/package.json";
import { fingerprint } from "../../packages/contracts/src/operations.ts";
import { tasks } from "../context/tasks.ts";
import { summarize } from "../reports/context.ts";
import { criteria } from "./criteria.ts";
import { suites } from "./suites.ts";

const git = Bun.spawnSync(["git", "rev-parse", "HEAD"]);
assert(git.success);
const report = await Bun.file("dist/system/report.json").json();
assert.equal(report.commit, git.stdout.toString().trim(), "Missing or stale system checks.");
assert.equal(report.checks.length, suites.length);
for (const [i, suite] of suites.entries()) {
  const result = report.checks[i];
  assert(
    result.name === suite.name &&
      result.exit === 0 &&
      result.result === "passed" &&
      result.passed >= suite.minimum &&
      result.failed === 0 &&
      result.skipped === 0,
    suite.name,
  );
}
const sums = readFileSync("dist/system/SHA256SUMS");
assert(
  verify(
    "sha256",
    sums,
    readFileSync("dist/system/test.pem"),
    readFileSync("dist/system/SHA256SUMS.sig"),
  ),
);
const asset = `harness-${version}-${process.platform}-${process.arch}.tar.gz`;
const digest = createHash("sha256")
  .update(readFileSync(`dist/release/${asset}`))
  .digest("hex");
assert.equal(report.candidate.asset, asset);
assert.equal(report.candidate.archiveSha256, digest);
assert(sums.toString().split("\n").includes(`${digest}  ${asset}`));
const context = await Bun.file("dist/system/context.json").json();
assert.equal(context.taskDigest, fingerprint(tasks));
assert.deepEqual(context.criteria, criteria);
assert(context.modelSha256 && context.runnerSha256);
const comparison = summarize(context.rows);
assert.deepEqual(comparison.results, context.results);
if (
  comparison.blocked.length ||
  report.decision !== "passed" ||
  report.context !== "passed" ||
  report.blocked.length
) {
  console.error("Release blocked", [...new Set([...report.blocked, ...comparison.blocked])]);
  process.exitCode = 1;
} else console.log("System release criteria passed for", digest);
