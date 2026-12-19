import assert from "node:assert/strict";
import { test } from "node:test";
import { addItem, createCart, receipt, subtotal, total } from "../../src/cart.js";
import { formatCents } from "../../src/money.js";

test("receipt amounts use two fractional digits", () => {
  for (const [amount, price] of [
    [1005, "$10.05"],
    [0, "$0.00"],
    [7, "$0.07"],
    [200, "$2.00"],
    [-7, "-$0.07"],
    [-1005, "-$10.05"],
    [1750, "$17.50"],
    [-2399, "-$23.99"],
  ]) {
    assert.equal(formatCents(amount), price);
  }
});

test("items and the final charge share the same formatting", () => {
  const cart = createCart();
  addItem(cart, { sku: "tea", priceCents: 1005 });
  addItem(cart, { sku: "bag", priceCents: 1 });
  assert.equal(subtotal(cart), 1006);
  assert.equal(total(cart), 1505);
  assert.equal(receipt(cart), "1 x tea  $10.05\n1 x bag  $0.01\nTotal  $15.05");
});

test("merging quantities still qualifies for free shipping at the threshold", () => {
  const cart = addItem(createCart(), { sku: "tin", priceCents: 2500 });
  addItem(cart, { sku: "tin", priceCents: 2500 });
  assert.equal(cart.items.length, 1);
  assert.equal(total(cart), 5000);
  assert.equal(receipt(cart), "2 x tin  $50.00\nTotal  $50.00");
});
