import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { operationKeySchema } from "@repo/contracts/operations";
import { type Inspection, inspectWorkspace } from "@repo/tools";
import { workspaceIdentity } from "@repo/workspace";
import {
  parseInspection,
  parseManagedResponse,
  parseResponse,
  verifiedAnswer,
} from "../src/modes/ask.ts";
import { verifyProposal } from "../src/modes/code.ts";
import { missingPlanReads } from "../src/modes/plan.ts";

const reference = { path: "src/total.ts", start: 2, end: 3 };
const answer = "The total includes the fixed shipping charge.";
const reply = { answer, references: [reference] };
const plan = [
  "## Changes",
  "Make shipping depend on the subtotal.",
  "## Dependencies",
  "The receipt uses this calculation.",
  "## Risks",
  "Charging twice would change existing receipts.",
  "## Checks",
  "Verify totals on both sides of the threshold.",
].join("\n");

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-evidence-")));
  const path = join(root, reference.path);
  mkdirSync(join(root, "src"));
  writeFileSync(
    path,
    "const shipping = 499;\nexport function total(cents: number) {\n  return cents + shipping;\n}\n",
  );
  const workspace = { root, identity: workspaceIdentity(root), protectedRoots: [] };
  const signal = AbortSignal.timeout(5000);
  return {
    workspace,
    path,
    read: () => inspectWorkspace(workspace, { tool: "read", ...reference }, signal),
    search: () =>
      inspectWorkspace(workspace, { tool: "search", path: ".", query: "shipping" }, signal),
    [Symbol.dispose]() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("only a complete, bounded read-only proposal is accepted in every mode", () => {
  const actions: Inspection[] = [
    { tool: "list", path: "." },
    { tool: "read", ...reference },
    { tool: "search", query: "total", path: "src" },
    { tool: "git-status" },
  ];
  for (const mode of ["ask", "plan", "code"] as const) {
    const text = JSON.stringify({ actions });
    expect(parseResponse(text, mode)).toEqual({ actions });
    expect(parseResponse(`\`\`\`json\n${text}\n\`\`\``, mode)).toEqual({ actions });
    for (const invalid of [
      '{"actions":[',
      text + text,
      JSON.stringify({ actions: [] }),
      JSON.stringify({ actions: [...actions, actions[0]] }),
      JSON.stringify({ actions: [{ tool: "create", path: "x", text: "bad" }] }),
      JSON.stringify({ actions: [{ tool: "run", command: "bun", args: ["--version"] }] }),
      JSON.stringify({ actions: [{ tool: "git-status", shell: "bad" }] }),
      JSON.stringify({ actions, ...reply }),
    ])
      expect(() => parseResponse(invalid, mode)).toThrow();
  }
});

test("a plan requires each section and cannot bypass evidence verification", () => {
  const response = { answer: plan, references: [reference] };
  expect(parseResponse(JSON.stringify(response), "plan")).toEqual(response);
  expect(parseResponse(JSON.stringify(reply), "ask")).toEqual(reply);
  for (const invalid of [
    answer,
    plan.replace("## Checks", ""),
    plan.replace("## Dependencies", "## Risks"),
    plan.replace("The receipt uses this calculation.", ""),
    "## Changes\n## Dependencies\n## Risks\n## Checks\nRun tests.",
  ])
    expect(() => parseResponse(JSON.stringify({ ...response, answer: invalid }), "plan")).toThrow();
});

test("reviews retain a real boundary error and reject unsupported or contradictory findings", async () => {
  using f = fixture();
  const source = "return cents > 1000 ? cents : cents + shipping;";
  writeFileSync(
    f.path,
    `const shipping = 499;\nexport function total(cents: number) {\n  ${source}\n}\n`,
  );
  const { total } = await import(f.path);
  expect(total(1000)).toBe(1499);
  expect(total(1001)).toBe(1001);
  const { files } = await f.read();
  const finding = {
    requirement: "Free shipping from 1000 cents",
    input: "1000 cents",
    expected: "1000",
    inferred: "1499",
    countercheck: "The strict comparison only waives shipping above the threshold.",
    source,
  };
  const review = {
    summary: "Shipping depends on the subtotal.",
    findings: [finding],
    references: [reference],
  };
  for (const format of [null, "review", "review-or-inspect"] as const) {
    function check(result: unknown) {
      const text = JSON.stringify(format ? { result } : result);
      const decision = parseInspection(text, "ask", format, true);
      if (!("answer" in decision)) throw new Error("Expected a review.");
      return verifiedAnswer(
        f.workspace,
        decision,
        files,
        "Review the total. Free shipping from 1000 cents.",
      );
    }
    const verified = check(review);
    expect(verified.text).toContain("Possible defect · Unverified");
    expect(verified.text).toContain(finding.inferred);
    expect(verified.text).not.toContain(source);
    expect(verified.files).toEqual(files);
    expect(() => check(reply)).toThrow();
    for (const change of [
      { source: source.replace(">", ">=") },
      { requirement: "Free shipping from 500 cents" },
      { requirement: source },
      { inferred: "1000.0" },
      { source: "const shipping = 499;" },
      { input: " " },
      { inferred: finding.expected },
      { countercheck: undefined },
      { countercheck: "token=hidden-value" },
    ]) {
      expect(() => check({ ...review, findings: [{ ...finding, ...change }] })).toThrow();
    }
  }
});

test("only Code accepts exact replacements, separately from requests for more evidence", () => {
  const edit = { path: reference.path, before: "cents + shipping", after: "cents" };
  const proposal = { ...reply, edits: [edit] };
  const frame = (result: unknown) => JSON.stringify({ result });
  const read = { actions: [{ tool: "read" as const, ...reference }] };
  expect(parseManagedResponse(frame(read), "code", "code-or-inspect")).toEqual(read);
  expect(() => parseManagedResponse(frame(read), "code", "code")).toThrow();
  for (const mode of ["ask", "plan"] as const) {
    const candidate = { ...proposal, answer: mode === "ask" ? answer : plan };
    expect(() => parseResponse(JSON.stringify(candidate), mode)).toThrow();
    expect(() => parseManagedResponse(frame(candidate), mode, "code")).toThrow();
  }
  for (const candidate of [proposal, { ...reply, edits: [] }]) {
    expect(parseResponse(JSON.stringify(candidate), "code")).toEqual(candidate);
    for (const format of ["code", "code-or-inspect"] as const) {
      expect(parseManagedResponse(frame(candidate), "code", format)).toEqual(candidate);
      expect(() => parseManagedResponse(frame(reply), "code", format)).toThrow();
    }
  }
  for (const invalid of [
    reply,
    { ...proposal, ...read },
    { ...proposal, edits: [{ ...edit, before: "" }] },
  ])
    expect(() => parseResponse(JSON.stringify(invalid), "code")).toThrow();
});

test("a proposal needs a current read of every target and leaves the checkout untouched", async () => {
  using f = fixture();
  const original = readFileSync(f.path, "utf8");
  const request = operationKeySchema.parse("code-1");
  const { files: reads } = await f.read();
  const { files: matches } = await f.search();
  const description = verifiedAnswer(
    f.workspace,
    {
      answer,
      references: [{ ...reference, start: 3 }],
    },
    matches,
  );
  const edit = { path: reference.path, before: "cents + shipping", after: "cents" };
  const edits = [edit];
  const apply = () => verifyProposal(f.workspace, request, edits, reads, description);
  expect(() => verifyProposal(f.workspace, request, edits, [], description)).toThrow();
  expect(() =>
    verifyProposal(f.workspace, request, [{ ...edit, before: "499" }], reads, description),
  ).toThrow();
  const proposal = apply();
  expect(proposal.text).toContain("/apply code-1");
  expect(proposal.files).toEqual(reads);
  expect(proposal.edits).toEqual(edits);
  expect(readFileSync(f.path, "utf8")).toBe(original);
  writeFileSync(f.path, original.replace("499", "500"));
  expect(apply).toThrow();
});

test("plan retries read missing mapped files and require the actual returned ranges", async () => {
  using f = fixture();
  const cart = { path: "src/cart.ts", start: 1, end: 200 };
  const testFile = { path: "cart.test.ts", start: 1, end: 200 };
  writeFileSync(join(f.workspace.root, cart.path), "export const cart = [];\n");
  writeFileSync(join(f.workspace.root, testFile.path), "import './src/cart';\n");
  const candidates = [reference.path, cart.path, testFile.path];
  const { files } = await f.read();
  const proposal = { answer: plan, references: [reference, cart, testFile] };
  expect(() => verifiedAnswer(f.workspace, proposal, files)).toThrow();
  const references = [...proposal.references, cart, { ...cart, path: "unmapped.ts" }];
  expect(missingPlanReads(references, candidates, files, 0)).toEqual([]);
  expect(missingPlanReads(references, candidates, files, 1)).toHaveLength(1);
  const batch = Array.from({ length: 5 }, (_, i) => ({ ...cart, path: `item-${i}.ts` }));
  expect(
    missingPlanReads(
      batch,
      batch.map((file) => file.path),
      files,
      8,
    ),
  ).toHaveLength(4);
  const reads = missingPlanReads(references, candidates, files, 8);
  expect(reads).toEqual([
    { tool: "read", ...cart },
    { tool: "read", ...testFile },
  ]);
  for (const read of reads) {
    const result = await inspectWorkspace(f.workspace, read, AbortSignal.timeout(2000));
    files.push(...result.files);
  }
  expect(missingPlanReads(references, candidates, files, 8)).toEqual([]);
  expect(() => verifiedAnswer(f.workspace, proposal, files)).toThrow();
  const revised = {
    answer: plan,
    references: [reference, { ...cart, end: 1 }, { ...testFile, end: 1 }],
  };
  expect(verifiedAnswer(f.workspace, revised, files).files).toHaveLength(3);
});

test("managed plans require all four sections and use only verified references", async () => {
  using f = fixture();
  const { files } = await f.read();
  const proposal = {
    changes: "Make shipping depend on the subtotal.",
    dependencies: "The receipt uses this calculation.",
    risks: "Charging twice would change existing receipts.",
    checks: "Verify totals on both sides of the threshold.",
    references: [reference],
  };
  const read = { actions: [{ tool: "read" as const, ...reference }] };
  const frame = (result: unknown) => JSON.stringify({ result });
  expect(parseManagedResponse(frame(read), "plan", "plan-or-inspect")).toEqual(read);
  expect(() => parseManagedResponse(frame(read), "plan", "plan")).toThrow();
  for (const format of ["plan-or-inspect", "plan"] as const) {
    const response = parseManagedResponse(frame(proposal), "plan", format);
    if (!("answer" in response)) throw new Error("Missing plan.");
    expect(response.answer).toBe(plan);
    expect(verifiedAnswer(f.workspace, response, files).text).toContain("src/total.ts:2-3");
    expect(() => verifiedAnswer(f.workspace, response, [])).toThrow();
    for (const invalid of [
      reply,
      { ...proposal, dependencies: undefined },
      { ...proposal, checks: "   " },
      { ...proposal, risks: "See src/total.ts:27." },
      { ...proposal, references: [] },
      { ...proposal, ...read },
    ])
      expect(() => parseManagedResponse(frame(invalid), "plan", format)).toThrow();
  }
});

test("answers cannot include fabricated inline line numbers or invalid ranges", () => {
  const calculation = {
    ...reply,
    answer: "The formatter calls dollars.toFixed(2) before display.",
  };
  expect(parseResponse(JSON.stringify(calculation), "ask")).toEqual(calculation);
  for (const text of [
    "See src/total.ts:4-8.",
    "See src/total.ts: 10.",
    "See line: 20.",
    "See src/total.ts#L20.",
    "See lines 9–21.",
    "See L20.",
    "See src/total.ts(4,5).",
    "Answer\u001b[2J",
    " ",
  ])
    expect(() => parseResponse(JSON.stringify({ ...reply, answer: text }), "ask")).toThrow();
  for (const references of [
    [],
    Array(13).fill(reference),
    [{ ...reference, path: "../src/total.ts" }],
    [{ ...reference, start: 0 }],
    [{ ...reference, start: 1.5 }],
    [{ ...reference, start: 4 }],
    [{ ...reference, extra: true }],
  ])
    expect(() => parseResponse(JSON.stringify({ answer, references }), "ask")).toThrow();
});

test("the footer uses inspected ranges and rechecks versions before display", async () => {
  using f = fixture();
  const { files } = await f.read();
  const parsed = parseResponse(JSON.stringify(reply), "ask");
  if ("actions" in parsed) throw new Error("Expected an answer.");
  expect(verifiedAnswer(f.workspace, parsed, files).text).toBe(
    `${answer}\n\nReferences\nsrc/total.ts:2-3`,
  );
  for (const invalid of [{ start: 1 }, { end: 4 }, { path: "src/missing.ts" }]) {
    const fabricated = { answer, references: [{ ...reference, ...invalid }] };
    expect(() => verifiedAnswer(f.workspace, fabricated, files)).toThrow();
  }
  writeFileSync(f.path, "export const total = () => 0;\n");
  expect(() => verifiedAnswer(f.workspace, parsed, files)).toThrow();
});

test("search hits cannot authorize citations to the gap between matching lines", async () => {
  using f = fixture();
  const { files } = await f.search();
  expect(() => verifiedAnswer(f.workspace, reply, files)).toThrow();
  const match = { ...reference, start: 3 };
  const valid = { answer, references: [match, match] };
  expect(verifiedAnswer(f.workspace, valid, files).text).toBe(
    `${answer}\n\nReferences\nsrc/total.ts:3-3`,
  );
  writeFileSync(join(f.workspace.root, ".gitignore"), "src/\n");
  expect(() => verifiedAnswer(f.workspace, valid, files)).toThrow();
});
