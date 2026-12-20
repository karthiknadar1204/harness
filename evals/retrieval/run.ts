import { benchmark } from "./benchmark.ts";

const small = await benchmark("small");
const large = await benchmark("large");
process.stdout.write(`${JSON.stringify([small, large], null, 2)}\n`);
