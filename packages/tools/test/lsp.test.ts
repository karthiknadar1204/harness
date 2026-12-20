import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LanguageFile, languageQuery } from "../src/lsp.ts";

const imports = new Map<string, string>();
const files = [
  { path: "src/value.ts", text: "export function formatCents(n: number) { return n / 100; }" },
  { path: "src/index.ts", text: 'export { formatCents as cents } from "./value.ts";' },
  {
    path: "src/client.ts",
    text: 'import { cents as display } from "./index";\r\nconst value = display(10);',
  },
  {
    path: "src/view.tsx",
    text: 'import { formatCents } from "./value";\nconst view = <p>{formatCents(20)}</p>;',
  },
  {
    path: "src/other.ts",
    text: "function run(formatCents: (n:number) => string) { return formatCents(30); }",
  },
  { path: "src/label.js", text: 'export const label = "formatCents";' },
];
const definition = { path: "src/value.ts", line: 1, column: 17 };
const alias = { path: "src/client.ts", line: 2, column: 15 };

test("definitions and references follow re-exports and aliases, ignoring shadowed names and strings", () => {
  const signal = AbortSignal.timeout(5000);
  expect(languageQuery(files, imports, alias, "definitions", signal)).toEqual([definition]);
  const refs = languageQuery(files, imports, definition, "references", signal);
  expect(refs).toContainEqual(alias);
  expect(refs).toContainEqual({ path: "src/view.tsx", line: 2, column: 18 });
  expect(new Set(refs.map(({ path }) => path))).toEqual(
    new Set(["src/value.ts", "src/index.ts", "src/client.ts", "src/view.tsx"]),
  );
  expect(languageQuery(files, imports, alias, "references", signal)).toEqual(refs);
});

test("one-based positions use UTF-16 columns, preserve CRLF and reject out-of-range locations", () => {
  const signal = AbortSignal.timeout(5000);
  const path = "money.mts";
  const text = 'const label = "💰"; const amount = 100;\r\namount;';
  const source = [{ path, text }];
  const at = { path, line: 2, column: 1 };
  expect(languageQuery(source, imports, at, "definitions", signal)).toEqual([
    { path, line: 1, column: text.indexOf("amount") + 1 },
  ]);
  for (const location of [
    { ...at, column: 0 },
    { ...at, column: 300 },
    { ...at, line: 3 },
    { ...at, path: "missing.ts" },
  ])
    expect(languageQuery(source, imports, location, "references", signal)).toEqual([]);
});

test("diagnostics use the supplied project and never include source literals or unresolved dependencies", () => {
  const signal = AbortSignal.timeout(5000);
  const target = { path: "src/a.ts", line: 1, column: 1 };
  const text = [
    'import { formatCents } from "./value";',
    'import "external-package";',
    'const n: number = "private-literal";',
    'formatCents("hidden");',
    "console.log([1, 2].map(x => x + 1));",
    "const nums = new Map<string, number>();",
    'nums.set("key", "private-value");',
  ].join("\n");
  const errors = languageQuery(
    [...files, { path: target.path, text }],
    imports,
    target,
    "diagnostics",
    signal,
  );
  expect(errors.map((e) => [e.code, e.line])).toEqual([
    [2322, 3],
    [2345, 4],
    [2345, 7],
  ]);
  expect(JSON.stringify(errors)).not.toMatch(/private|hidden|external|\/project|library.d.ts/);
  expect(errors.every((e) => e.message && e.path === target.path)).toBe(true);
  const broken = [{ path: target.path, text: "export const n = ;" }];
  expect(languageQuery(broken, imports, target, "diagnostics", signal)).toMatchObject([
    { code: 1109, line: 1, column: 18 },
  ]);
});

test("a changed or omitted module cannot reuse definitions from another snapshot", () => {
  const signal = AbortSignal.timeout(5000);
  const next = files.map((file) =>
    file.path === definition.path ? { ...file, text: `\n\n${file.text}` } : file,
  );
  expect(languageQuery(next, imports, alias, "definitions", signal)).toEqual([
    { ...definition, line: 3 },
  ]);
  const missing = files.filter((file) => file.path !== definition.path);
  expect(languageQuery(missing, imports, alias, "definitions", signal)).toEqual([]);
  expect(languageQuery(missing, imports, alias, "references", signal)).toEqual([]);
  expect(languageQuery(files, imports, alias, "definitions", signal)).toEqual([definition]);
});

test("the service excludes disk imports, hidden paths, project configuration and plugins", () => {
  const signal = AbortSignal.timeout(5000);
  const folder = mkdtempSync(join(tmpdir(), "harness-language-"));
  const marker = join(folder, "plugin-ran");
  try {
    const outside = join(folder, "outside.ts");
    const plugin = join(folder, "plugin.js");
    writeFileSync(outside, "export function total(n: number) { return n; }");
    writeFileSync(plugin, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "yes");`);
    const path = "app.ts";
    const source = [
      { path, text: `import { total } from "${outside}";\ntotal("ten");\n[1].map(n=>n);` },
      { path: ".private/skip.ts", text: "export const skip = 42;" },
      { path: "node_modules/library/index.ts", text: "export const skip = 42;" },
      {
        path: "tsconfig.json",
        text: JSON.stringify({ compilerOptions: { plugins: [{ name: plugin }] } }),
      },
    ];
    const call = { path, line: 2, column: 1 };
    expect(languageQuery(source, imports, call, "definitions", signal)).toEqual([]);
    expect(languageQuery(source, imports, call, "diagnostics", signal)).toEqual([]);
    expect(
      languageQuery(source, imports, { ...call, line: 3, column: 5 }, "definitions", signal),
    ).toEqual([]);
    for (const file of source.slice(1))
      expect(
        languageQuery(
          source,
          imports,
          { path: file.path, line: 1, column: 14 },
          "definitions",
          signal,
        ),
      ).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("language queries enforce cancellation, input and result limits", () => {
  const signal = AbortSignal.timeout(5000);
  const inspect = (sources: LanguageFile[]) =>
    languageQuery(sources, imports, definition, "references", signal);
  const source = { path: definition.path, text: "export function formatCents() {}\n" };
  expect(() =>
    languageQuery(files, imports, definition, "references", AbortSignal.abort()),
  ).toThrow();
  expect(() => inspect(Array(257).fill(source))).toThrow("Too many");
  expect(() => inspect([{ ...source, text: "🙂".repeat(524289) }])).toThrow("2 MiB");
  expect(() => inspect([source, source])).toThrow("Duplicate");
  const repeated = [{ ...source, text: source.text + "formatCents();\n".repeat(200) }];
  expect(inspect(repeated)).toHaveLength(128);
});
