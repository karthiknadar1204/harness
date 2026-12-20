import es5 from "typescript-engine/lib/lib.es5.d.ts" with { type: "text" };
import collections from "typescript-engine/lib/lib.es2015.collection.d.ts" with { type: "text" };
import core from "typescript-engine/lib/lib.es2015.core.d.ts" with { type: "text" };
import generator from "typescript-engine/lib/lib.es2015.generator.d.ts" with { type: "text" };
import iterable from "typescript-engine/lib/lib.es2015.iterable.d.ts" with { type: "text" };
import promise from "typescript-engine/lib/lib.es2015.promise.d.ts" with { type: "text" };
import proxy from "typescript-engine/lib/lib.es2015.proxy.d.ts" with { type: "text" };
import reflect from "typescript-engine/lib/lib.es2015.reflect.d.ts" with { type: "text" };
import symbol from "typescript-engine/lib/lib.es2015.symbol.d.ts" with { type: "text" };
import wellKnown from "typescript-engine/lib/lib.es2015.symbol.wellknown.d.ts" with {
  type: "text",
};
import includes from "typescript-engine/lib/lib.es2016.array.include.d.ts" with { type: "text" };
import properties from "typescript-engine/lib/lib.es2017.object.d.ts" with { type: "text" };
import flat from "typescript-engine/lib/lib.es2019.array.d.ts" with { type: "text" };
import entries from "typescript-engine/lib/lib.es2019.object.d.ts" with { type: "text" };
import strings from "typescript-engine/lib/lib.es2021.string.d.ts" with { type: "text" };
import at from "typescript-engine/lib/lib.es2022.array.d.ts" with { type: "text" };

export const standardLibrary = [
  es5,
  core,
  collections,
  generator,
  iterable,
  promise,
  proxy,
  reflect,
  symbol,
  wellKnown,
  includes,
  properties,
  flat,
  entries,
  strings,
  at,
].join("\n");
