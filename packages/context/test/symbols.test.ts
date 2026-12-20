import { expect, test } from "bun:test";
import { createSymbolIndex } from "../src/index/invalidate.ts";
import { matchingSymbols } from "../src/index/map.ts";
import { extractSymbols, supportsSymbols } from "../src/index/symbols.ts";

test("TypeScript sites preserve the original identifier, one-based coordinates and imported call target", () => {
  const text = [
    'import { charge as pay } from "./shop";',
    "export function total(cart: Cart) {",
    "  return pay(cart.price());",
    "}",
  ].join("\r\n");
  expect(extractSymbols("billing/total.mts", text).sites).toEqual([
    { name: "charge", kind: "reference", line: 1, column: 10 },
    { name: "pay", kind: "definition", line: 1, column: 20 },
    { name: "total", kind: "definition", line: 2, column: 17 },
    { name: "cart", kind: "definition", line: 2, column: 23 },
    { name: "Cart", kind: "reference", line: 2, column: 29 },
    {
      name: "pay",
      kind: "call",
      line: 3,
      column: 10,
      importedName: "charge",
      importedFrom: "billing/shop",
    },
    { name: "cart", kind: "reference", line: 3, column: 14 },
    { name: "price", kind: "call", line: 3, column: 19 },
  ]);
});

test("shadowing parameters, local functions and member calls stay separate from imported calls", () => {
  const text = [
    'import { charge as pay } from "./billing.js";',
    "function review(pay) { pay() }",
    "function reopen() { pay(); function pay() {} }",
    "api.pay();",
    "(pay)();",
  ].join("\n");
  const calls = extractSymbols("checkout.js", text).sites.filter((site) => site.kind === "call");
  expect(calls.map(({ line, importedName }) => [line, importedName])).toEqual([
    [2, undefined],
    [3, undefined],
    [4, undefined],
    [5, "charge"],
  ]);
});

test("JSX components and calls in expressions exclude intrinsic tags, literals and closing tags", () => {
  const text = [
    'import {Label as Price} from "./label";',
    'const view = <div><ui.Card title="ignored"><Price>{render(price)}</Price></ui.Card></div>;',
  ].join("\n");
  for (const path of ["checkout.tsx", "checkout.jsx"]) {
    const { sites } = extractSymbols(path, text);
    expect(sites.map((site) => site.name)).toEqual([
      "Label",
      "Price",
      "view",
      "ui",
      "Card",
      "Price",
      "render",
      "price",
    ]);
    expect(
      sites.filter((site) => site.kind === "call").map((site) => site.importedName ?? site.name),
    ).toEqual(["Card", "Label", "render"]);
  }
});

test("JavaScript and TypeScript module variants support constructors, private and optional method calls", () => {
  const text = [
    "class Price {",
    "  #cents() { return 42; }",
    "  dollars() { return this.#cents() / 100; }",
    "}",
    "new Price()?.dollars?.();",
  ].join("\n");
  for (const path of ["api.js", "api.cjs", "api.mjs", "api.ts", "api.cts", "api.mts"]) {
    expect(supportsSymbols(path)).toBe(true);
    const { sites } = extractSymbols(path, text);
    expect(sites.filter((site) => site.kind === "definition").map((site) => site.name)).toEqual([
      "Price",
      "#cents",
      "dollars",
    ]);
    expect(sites.filter((site) => site.kind === "call").map((site) => site.name)).toEqual([
      "#cents",
      "Price",
      "dollars",
    ]);
  }
  expect(supportsSymbols("api.ts.map")).toBe(false);
  expect(extractSymbols("api.md", text).sites).toEqual([]);
});

test("redaction precedes parsing and keeps later lines aligned without indexing secret or literal text", () => {
  const text = [
    "// ignoredCall()",
    "/* function notReal() {} */",
    'const message = "quotedCall(fake)";',
    "const apiKey = fromVault();",
    "[REDACTED]",
    "const ghp_abcdef1234567890 = other;",
    "send(message);",
  ].join("\n");
  expect(extractSymbols("receipt.ts", text).sites).toEqual([
    { name: "message", kind: "definition", line: 3, column: 7 },
    { name: "send", kind: "call", line: 7, column: 1 },
    { name: "message", kind: "reference", line: 7, column: 6 },
  ]);
});

test("large files reserve room for later definitions and calls and pathological input can fall back", () => {
  const file = `${"x;\n".repeat(2000)}function total() { return cents(); }`;
  const { sites, partial } = extractSymbols("dense.ts", file);
  expect(partial).toBe(true);
  expect(sites.length).toBeLessThanOrEqual(1024);
  expect(sites.slice(-2).map((site) => site.name)).toEqual(["total", "cents"]);
  expect(extractSymbols("binary.ts", "a\0b").sites).toEqual([]);
  expect(extractSymbols("too-deep.ts", "(".repeat(20000))).toEqual({ sites: [], partial: true });
});

test("symbol queries report omitted declarations on cold and cached lookups until the file changes", async () => {
  const index = createSymbolIndex();
  const signal = AbortSignal.timeout(5000);
  const prefix = Array.from({ length: 256 }, (_, i) => `const v${i} = 1;`);
  const body = "export function needle(){}\nneedle();";
  const path = "large.ts";
  const file = { path, version: "first", text: [...prefix, body].join("\n") };
  for (const parsed of [1, 0]) {
    const result = await index([file], "project", signal);
    expect(result.parsed).toBe(parsed);
    expect(result.partial).toBe(true);
    expect(matchingSymbols(result.indexed, "needle").map((hit) => hit.reason)).toEqual([
      "call needle",
    ]);
  }
  const updated = { path, version: "second", text: [...prefix.slice(1), body].join("\n") };
  for (const parsed of [1, 0]) {
    const result = await index([updated], "project", signal);
    expect(result.parsed).toBe(parsed);
    expect(result.partial).toBe(false);
    expect(matchingSymbols(result.indexed, "needle").map((hit) => hit.reason)).toEqual([
      "definition needle",
      "call needle",
    ]);
  }
});
