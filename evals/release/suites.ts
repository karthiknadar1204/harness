export const suites = [
  {
    name: "grading controls and provider outage",
    files: ["evals/context/controls.test.ts"],
    minimum: 2,
  },
  { name: "installation and account journey", files: ["apps/api/e2e/journey.test.ts"], minimum: 1 },
  {
    name: "account isolation and concurrent operations",
    files: ["apps/api/integration"],
    minimum: 55,
  },
  {
    name: "lost upload responses and privacy",
    files: ["apps/api/e2e/sharing.test.ts"],
    minimum: 1,
  },
  {
    name: "hostile repository, stale tabs and retired models",
    files: ["tests/e2e/policy"],
    minimum: 3,
  },
  {
    name: "stream interruptions and single settlement",
    files: ["apps/api/e2e/recovery/provider.test.ts"],
    minimum: 11,
  },
  {
    name: "process death, disk full and file recovery",
    files: ["tests/e2e/recovery", "apps/cli/test/terminal/recovery.test.ts"],
    minimum: 5,
  },
  {
    name: "migration rollback and backups",
    files: ["packages/session/test/migrate.test.ts"],
    minimum: 7,
  },
  {
    name: "inference replay and cancellation",
    files: [
      "apps/cli/test/terminal/inference.test.ts",
      "apps/cli/test/terminal/generation.test.ts",
    ],
    minimum: 10,
  },
];
