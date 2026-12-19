const promotions = new Map([
  ["SAVE10", (price) => Math.round((price * 9) / 10)],
  ["TAKE5", (price) => Math.max(price - 500, 0)],
]);

export function findDiscount(code) {
  return promotions.get(code.trim()) ?? null;
}

export function applyDiscount(price, promotion) {
  return promotion ? promotion(price) : price;
}
