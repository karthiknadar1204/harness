import { applyDiscount, findDiscount } from "./discount.js";
import { formatCents } from "./money.js";

export function createCart() {
  return { code: null, items: [] };
}

export function addItem(cart, item) {
  const line = cart.items.find((entry) => entry.sku === item.sku);
  const quantity = item.qty ?? 1;
  if (line) line.qty += quantity;
  else cart.items.push({ ...item, qty: quantity });
  return cart;
}

function cost(item) {
  return item.qty * item.priceCents;
}

export function subtotal(cart) {
  let sum = 0;
  for (const item of cart.items) sum += cost(item);
  return sum;
}

export function total(cart) {
  const promotion = cart.code && findDiscount(cart.code);
  const amount = applyDiscount(subtotal(cart), promotion);
  return amount < 5000 ? amount + 499 : amount;
}

export function receipt(cart) {
  const output = [];
  for (const item of cart.items) {
    output.push(`${item.qty} x ${item.sku}  ${formatCents(cost(item))}`);
  }
  output.push(`Total  ${formatCents(total(cart))}`);
  return output.join("\n");
}
