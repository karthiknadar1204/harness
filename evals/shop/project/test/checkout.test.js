import assert from "node:assert/strict";
import { test } from "node:test";
import { addItem, createCart, total } from "../src/cart.js";
import { formatCents } from "../src/money.js";

test("checkout applies the discount and then calculates shipping", () => {
  const cart = addItem(createCart(), { sku: "book", priceCents: 5100 });
  assert.equal(total(cart), 5100);
  cart.code = "SAVE10";
  assert.equal(total(cart), 5089);
});

test("refunds display a minus sign", () => {
  assert.equal(formatCents(-2399), "-$23.99");
});
