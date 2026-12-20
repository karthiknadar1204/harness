import { expect, test } from "bun:test";
import { createSymbolIndex } from "../src/index/invalidate.ts";
import { rankFiles } from "../src/index/map.ts";

async function parse(sources: Record<string, string>) {
  const files = Object.entries(sources).map(([path, text]) => ({ path, text, version: "1" }));
  const { indexed } = await createSymbolIndex()(files, "project", AbortSignal.timeout(5000));
  return indexed;
}

test("a mentioned or changed caller brings in its dependency and its own callers", async () => {
  const shop = "src/shop.ts";
  const files = await parse({
    [shop]: 'import { charge } from "./billing";\nexport function buy() { charge(); }',
    "src/billing.ts": "export function charge() {}",
    "src/unrelated.ts": "export function charge() {}",
    "src/duplicate.ts": "export function buy() {}",
    "test/buy.ts": 'import { buy } from "../src/shop"; buy();',
  });
  for (const scope of [
    { mentioned: [shop], changed: [] },
    { mentioned: [], changed: [shop] },
  ]) {
    const ranked = rankFiles(files, { ...scope, terms: [] });
    expect(ranked.map((file) => file.path).sort()).toEqual(["src/billing.ts", shop, "test/buy.ts"]);
    expect(ranked.find((item) => item.path === "src/billing.ts")?.reason).toBe("definition charge");
    expect(ranked.find((item) => item.path === "test/buy.ts")?.reason).toBe("call buy");
  }
});

test("relative imports follow aliases, module extensions and directory indexes without shadowed calls", async () => {
  const shop = "src/cart/shop.ts";
  const files = await parse({
    [shop]: [
      'import { charge as pay } from "../billing.js";',
      'import { audit } from "../logs";',
      'import { ship } from "../orders";',
      "export function buy(ship: () => void) { pay(); ship(); audit(); }",
    ].join("\n"),
    "src/billing.ts": "export function charge() {}",
    "src/logs/index.ts": "export function audit() {}",
    "src/orders.ts": "export function ship() {}",
    "src/cart/billing.ts": "export function charge() {}",
    "src/cart/another.ts": "export function pay() {}",
  });
  const ranked = rankFiles(files, { mentioned: [shop], changed: [], terms: [] });
  expect(ranked.map((item) => item.path)).toEqual([shop, "src/billing.ts", "src/logs/index.ts"]);
});
