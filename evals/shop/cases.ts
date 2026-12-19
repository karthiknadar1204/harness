import { readFileSync } from "node:fs";
import { join } from "node:path";

export const shopPath = join(import.meta.dir, "project");

function check(name: string) {
  return {
    path: `test/__hidden__/${name}.test.js`,
    text: readFileSync(join(import.meta.dir, "checks", `${name}.js`), "utf8"),
  };
}

export const pricing = {
  prompt: "Customers see $10.5 on receipts for items priced at 1005 cents. Fix this and verify it.",
  independent: [check("prices")],
};

export const coupons = {
  prompt:
    "A customer entered save10 at checkout and the discount was missing. SAVE10 worked. Fix this and verify it.",
  independent: [...pricing.independent, check("coupons")],
};
