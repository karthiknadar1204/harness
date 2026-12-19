import assert from "node:assert/strict";
import { test } from "node:test";
import { addItem, createCart, total } from "../../src/cart.js";
import { findDiscount } from "../../src/discount.js";

test("customers can redeem both promotions regardless of typing style", () => {
  const cart = addItem(createCart(), { sku: "kettle", priceCents: 7000 });
  for (const [code, expected] of [
    ["SAVE10", 6300],
    ["save10", 6300],
    ["  SaVe10 ", 6300],
    ["take5", 6500],
    ["TAKE5", 6500],
  ]) {
    cart.code = code;
    assert.ok(findDiscount(code));
    assert.equal(total(cart), expected);
  }
});

test("unknown promotions are rejected", () => {
  const cart = addItem(createCart(), { sku: "kettle", priceCents: 7000 });
  cart.code = "save100";
  assert.equal(findDiscount(cart.code), null);
  assert.equal(total(cart), 7000);
});
