import { expect, test } from "bun:test";
import { requirePlan } from "../src/modes/plan.ts";

const plan = [
  "## Changes",
  "Adjust labels.",
  "## Dependencies",
  "None.",
  "## Risks",
  "Long labels may wrap.",
  "## Checks",
  "Test narrow screens.",
].join("\n");

test("a subsection can supply content for its parent section", () => {
  expect(() => requirePlan(plan)).not.toThrow();
  expect(() => requirePlan(plan.replace("Adjust", "### UI\nAdjust"))).not.toThrow();
});

test("a nested heading cannot replace a required section", () => {
  expect(() => requirePlan(plan.replace("## Checks", "### Checks"))).toThrow();
});

test("an empty section or a subheading alone does not count as content", () => {
  for (const body of ["", "### UI"]) {
    expect(() => requirePlan(plan.replace("Adjust labels.", body))).toThrow();
  }
});

test("headings inside fenced examples cannot complete a plan", () => {
  for (const fence of ["```", "~~~"]) {
    expect(() => requirePlan([`${fence}md`, plan, fence].join("\n"))).toThrow();
  }
});

test("a shorter fence, a different marker or a code label cannot end an example", () => {
  for (const inner of ["```", "~~~~", "````ts"]) {
    expect(() => requirePlan(["````md", inner, plan, "````"].join("\n"))).toThrow();
  }
});

test("equal and longer matching fences restore normal parsing", () => {
  for (const fence of ["````", "~~~~"]) {
    for (const closer of [fence, fence + fence.charAt(0)]) {
      expect(() => requirePlan([fence, "sample", closer, plan].join("\n"))).not.toThrow();
    }
  }
});
