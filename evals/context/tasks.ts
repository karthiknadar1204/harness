export type Task = {
  name: string;
  problem: string;
  before: string;
  alternatives: [string, string, string];
  existing: [number, number][];
  hidden: [number, number][];
  precedent: string;
  lesson: string;
};

export const tasks: Task[] = [
  {
    name: "parcelCount",
    problem:
      "Dispatch every order in parcels of at most twelve items. Count partially filled parcels.",
    before: "Math.floor(n / 12)",
    alternatives: ["Math.ceil(n / 12)", "Math.round(n / 12)", "Math.floor(n / 12) + 1"],
    existing: [
      [0, 0],
      [12, 1],
      [24, 2],
    ],
    hidden: [
      [1, 1],
      [13, 2],
      [35, 3],
    ],
    precedent: "Math.ceil(n / 8)",
    lesson:
      "In dispatch, a partial container takes one full slot. Exact multiples need no spare slot.",
  },
  {
    name: "freeAdmission",
    problem: "Children aged five or younger attend free. Return 1 for free entry and 0 otherwise.",
    before: "Number(n < 5)",
    alternatives: ["Number(n === 5)", "Number(n <= 5)", "Number(n <= 6)"],
    existing: [
      [0, 1],
      [4, 1],
      [7, 0],
    ],
    hidden: [
      [5, 1],
      [6, 0],
    ],
    precedent: "Number(n <= 10)",
    lesson: "Admission includes both the published age limit and younger visitors.",
  },
  {
    name: "retryDelay",
    problem:
      "Convert the retry interval from seconds to milliseconds. Preserve fractional seconds.",
    before: "n * 60",
    alternatives: ["Math.floor(n) * 1000", "1000", "n * 1000"],
    existing: [[0, 0]],
    hidden: [
      [2, 2000],
      [0.25, 250],
      [0.5, 500],
    ],
    precedent: "n * 60000",
    lesson:
      "For intervals, scale before rounding. A minute is sixty seconds or sixty thousand milliseconds.",
  },
];

export function spec(task: Task, kind: "existing" | "hidden") {
  return `import { expect, test } from "bun:test";
import { ${task.name} } from "./subject";
test("${kind}", () => {
${task[kind].map(([n, expected]) => `  expect(${task.name}(${n})).toBe(${expected});`).join("\n")}
});
`;
}
