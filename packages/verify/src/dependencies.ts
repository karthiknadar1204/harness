import { isBuiltin } from "node:module";
import { dirname, extname, join } from "node:path";
import { CopyError, type Pair, type sources, testPattern } from "./candidate.ts";

type Reader = Pick<ReturnType<typeof sources>, "read" | "kind">;
const sourceExtensions = [".tsx", ".jsx", ".mts", ".ts", ".mjs", ".js", ".cts", ".cjs", ".json"];
const aliases = new Map([
  [".js", [".ts", ".tsx", ".mts"]],
  [".jsx", [".ts", ".tsx", ".mts"]],
  [".mjs", [".mts"]],
]);
const protectedCheck = /(?:^|\/)(?:tests?|__tests__)\//i;

function firstMatch(target: string, extensions: string[], { kind, read }: Reader) {
  for (const suffix of extensions) {
    const path = target + suffix;
    if (kind(path) !== "file") continue;
    const file = read(path);
    if (!file) throw new CopyError("A dependency changed during verification.");
    return file;
  }
  return null;
}

function resolveImport(request: string, reader: Reader) {
  const directoryOnly = request.endsWith("/");
  const target = directoryOnly ? request.slice(0, -1) : request;
  const extension = extname(target);
  if (extension && !sourceExtensions.includes(extension))
    throw new CopyError("A local import is missing or unsupported.");
  const entry = reader.kind(target);
  if (entry === "file") {
    const exact = extension && !directoryOnly && reader.read(target);
    if (!exact) throw new CopyError("A local import is missing or unsupported.");
    return exact;
  }
  if (!directoryOnly) {
    const direct = firstMatch(target, sourceExtensions, reader);
    if (direct) return direct;
    const alternatives = aliases.get(extension);
    if (alternatives) {
      const alternate = firstMatch(target.slice(0, -extension.length), alternatives, reader);
      if (alternate) return alternate;
    }
  }
  if (entry === "directory" && !reader.kind(join(target, "package.json"))) {
    const index = firstMatch(join(target, "index"), sourceExtensions, reader);
    if (index) return index;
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

export function dependencies(test: string, reader: Reader) {
  const entry = reader.read(test);
  if (!entry) throw new CopyError("The selected test is missing.");
  const files = new Map([[test, frozen(entry)]]);
  const resolved = new Map<string, Pair>();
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
        const request = join(dirname(file.path), item.path);
        const source = resolved.get(request) ?? resolveImport(request, reader);
        resolved.set(request, source);
        if (!files.has(source.path)) files.set(source.path, frozen(source));
      }
    }
  }
  return { files, external };
}
