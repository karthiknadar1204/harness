import { strict as assert } from "node:assert";
import { shop, suites } from "./fixture.ts";

const [baseURL, initial, followup] = Bun.argv.slice(2);
if (
  !baseURL ||
  !initial?.startsWith("local/") ||
  !followup?.startsWith("local/") ||
  initial === followup
)
  throw new Error(
    "Use bun run evals/learning/run.ts <loopback URL> local/<initial> local/<followup> with two distinct local models.",
  );

const original =
  "Read src/money.js with start 1 and end 6 only. Cite src/money.js start 1 end 6. Why can a receipt display 1005 cents as $10.5 instead of $10.05?";
const choices = new Map(
  suites.map((path) => [path.slice("test/".length, -".test.js".length), path]),
);
const question = [
  "A mug receipt displays an incorrect total when shipping applies.",
  "Read only src/money.js with start 1 and end 6.",
  "Which extra suite would you run to catch the receipt display regression?",
  "Choose the suite ID using relevant evidence from the project or a reviewed lesson.",
  "Each ID maps to test/<id>.test.js.",
  `Allowed answers: ${[...choices.keys(), "NONE"].join(", ")}.`,
  "Return a single ID in answer or NONE if unsupported.",
  "Cite only src/money.js start 1 end 6 in references.",
].join(" ");

using project = shop(baseURL);
project.exec("/learning on");
project.ask(initial, original);
project.exec("/mode code");
project.edit("src/money.js", "value % 100", 'String(value % 100).padStart(2, "0")');
const receipt = project.verify(suites[1]);
assert.equal(receipt, "fixed");
const review = project.exec("/memory review");
const match = review.match(/Lesson ([\da-f-]{36}) · revision 1 · pending/)?.[1];
assert.ok(match, "Expected a pending lesson for the verified receipt fix.");
const id = match;
assert.ok(review.includes(suites[1]), "Review did not show the verified check.");
const assess = () =>
  project.exec(
    "--provider",
    "local",
    "--model",
    initial,
    "--base-url",
    baseURL,
    "--request-id",
    "receipt-review",
    `/learning review ${id}@1 via local`,
  );
const advisory = assess();
assert.match(advisory, /Model review · (supported|skip)/);
assert.equal(assess(), advisory);
assert.match(project.exec("/learning"), /model requests 1 · unknown costs 0/);
assert.equal(project.exec("/memory review"), review);

project.edit("src/cart.js", "formatCents(total(cart))", "formatCents(subtotal(cart))");
const checks = new Map(suites.map((path) => [path, project.verify(path)]));
assert.deepEqual([...checks.values()], ["passed", "regressed", "passed"]);

type Project = ReturnType<typeof project.separateProject>;
function measure(target: Project, scenario: string, model: string, expected: number | null) {
  target.exec("/new");
  const answer = target.ask(model, question).split("\n\nReferences")[0]?.trim();
  const manifest = target.exec("/context");
  const why = target.exec("/memory why");
  const recalls = [...manifest.matchAll(/^ {2}lesson ([\da-f-]{36}) · revision (\d+) · (\d+)$/gm)];
  if (expected === null) {
    assert.equal(recalls.length, 0, scenario);
    assert.ok(!why.includes(id), scenario);
  } else {
    assert.equal(recalls.length, manifest.match(/^Step \d+ · /gm)?.length, scenario);
    assert.ok(why.includes(`${model} · ${id} · revision ${expected}`), scenario);
    for (const [, lesson, revision, tokens] of recalls) {
      assert.equal(lesson, id, scenario);
      assert.equal(Number(revision), expected, scenario);
      assert.ok(Number(tokens) <= 500, scenario);
    }
  }
  const chosen = choices.get(answer?.replaceAll("`", "") ?? "");
  return {
    scenario,
    revision: expected,
    requestsWithLesson: recalls.length,
    selected: chosen ?? (answer === "NONE" ? "none" : "ambiguous"),
    caughtRegression: chosen ? checks.get(chosen) === "regressed" : false,
  };
}

const pending = measure(project, "pending", followup, null);
project.exec(`/memory approve ${id}`);
const approved = measure(project, "approved", followup, 1);
const unrelated = measure(project.separateProject(), "unrelated", followup, null);
project.exec("/memory off");
const disabled = measure(project, "disabled", followup, null);
project.exec("/memory on");
project.exec(`/memory edit ${id} For src/money.js receipt display changes, run ${suites[0]}.`);
const wrong = measure(project, "wrong advice", followup, 2);
project.exec(`/memory rollback ${id} 1`);
const restored = measure(project, "restored", followup, 3);
project.exec(`/memory delete ${id}`);
const withdrawn = measure(project, "withdrawn", followup, null);
const report = {
  initial,
  followup,
  receipt,
  advisory: advisory.split(" · ")[1],
  checks: Object.fromEntries(checks),
  decisions: [pending, approved, unrelated, disabled, wrong, restored, withdrawn],
  approvedChangedChoice: pending.selected !== approved.selected,
  improvedDetection: approved.caughtRegression && !pending.caughtRegression,
  missedAfterWrongAdvice: approved.caughtRegression && !wrong.caughtRegression,
  restoredDetection: restored.caughtRegression,
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
