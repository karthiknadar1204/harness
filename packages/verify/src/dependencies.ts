import { isBuiltin } from "node:module";
import { dirname, extname, join } from "node:path";
import { CopyError, type Pair, type sources, testPattern } from "./candidate.ts";

type Reader = ReturnType<typeof sources>["read"];
const sourceExtensions = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
const protectedCheck = /(?:^|\/)(?:tests?|__tests__)\//i;

function resolveImport(path: string, specifier: string, read: Reader) {
  const target = join(dirname(path), specifier);
  const extension = extname(target);
  if (extension === ".json" || sourceExtensions.includes(extension)) {
    const file = read(target);
    if (file) return file;
    if (extension.endsWith("js")) {
      const alternate = read(`${target.slice(0, -2)}ts`);
      if (alternate) return alternate;
    }
  } else if (!extension) {
    for (const name of [target, join(target, "index")]) {
      for (const suffix of sourceExtensions) {
        const file = read(name + suffix);
        if (file) return file;
      }
    }
  }
  throw new CopyError("A local import is missing or unsupported.");
}

function imports(path: string, text: string) {
  const loader = path.endsWith(".tsx")
    ? "tsx"
    : path.endsWith(".jsx")
      ? "jsx"
      : path.endsWith("ts")
        ? "ts"
        : "js";
  try {
    return new Bun.Transpiler({ loader }).scanImports(text);
  } catch {
    throw new CopyError("Cannot determine the imports of a source file.");
  }
}

function frozen(file: Pair) {
  const { path, before } = file;
  if (!testPattern.test(path) && !protectedCheck.test(path)) return file;
  if (before === null) throw new CopyError("New tests need independent verification.");
  return { ...file, after: before };
}

export function dependencies(test: string, read: Reader) {
  const entry = read(test);
  if (!entry) throw new CopyError("The selected test is missing.");
  const files = new Map([[test, frozen(entry)]]);
  const external = new Set<string>();
  let remaining = 512;
  for (const file of files.values()) {
    if (file.path.endsWith(".json")) continue;
    for (const text of new Set([file.before, file.after])) {
      if (text === null) continue;
      for (const item of imports(file.path, text)) {
        if (--remaining < 0) throw new CopyError("The verification import limit was reached.");
        if (isBuiltin(item.path)) continue;
        if (!item.path.startsWith("./") && !item.path.startsWith("../")) {
          external.add(item.path);
          continue;
        }
        const source = resolveImport(file.path, item.path, read);
        if (!files.has(source.path)) files.set(source.path, frozen(source));
      }
    }
  }
  return { files, external };
}
