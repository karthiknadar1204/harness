import ts from "typescript-engine";
import { type LanguageFile, languageHost } from "./language/host.ts";

export type { LanguageFile } from "./language/host.ts";
export type LanguageLocation = {
  path: string;
  line: number;
  column: number;
  code?: number;
  message?: string;
};

const maxResults = 128;
const messages = new Map<number, string>([
  [1003, "Identifier expected."],
  [1109, "Expression expected."],
  [1128, "Declaration or statement expected."],
  [1160, "Unterminated template literal."],
  [2300, "Duplicate identifier."],
  [2322, "The assigned type is incompatible with the target type."],
  [2339, "The property does not exist on this type."],
  [2345, "The argument type does not match its parameter."],
  [2349, "The expression is not callable."],
  [2353, "Unknown property in an object literal."],
  [2365, "The operand types are incompatible with this operator."],
  [2366, "The function is missing a return value."],
  [2393, "Duplicate function implementation."],
  [2451, "Block-scoped variable declared more than once."],
  [2554, "The number of arguments does not match the signature."],
  [2556, "The spread argument must be a tuple or match a rest parameter."],
  [2722, "The called function may be undefined."],
  [2741, "A required property is missing."],
  [2769, "No overload matches this call."],
  [18047, "The value may be null."],
  [18048, "The value may be undefined."],
]);

function position(file: ts.SourceFile, { line, column }: LanguageLocation) {
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column) || column < 1) return null;
  const starts = file.getLineStarts();
  const start = starts[line - 1];
  if (start === undefined) return null;
  const end = starts[line] ?? file.text.length;
  const length = file.text.slice(start, end).replace(/[\r\n\u2028\u2029]+$/, "").length;
  return column <= length + 1 ? start + column - 1 : null;
}

function location(path: string, file: ts.SourceFile, offset: number): LanguageLocation {
  const { line, character } = file.getLineAndCharacterOfPosition(offset);
  return { path, line: line + 1, column: character + 1 };
}

function diagnostics(service: ts.LanguageService, file: ts.SourceFile, path: string) {
  const syntax = service.getSyntacticDiagnostics(file.fileName);
  const errors = syntax.length ? syntax : service.getSemanticDiagnostics(file.fileName);
  const result: LanguageLocation[] = [];
  for (const { code, start, category } of errors) {
    if (start === undefined || category !== ts.DiagnosticCategory.Error) continue;
    const message = messages.get(code) ?? (syntax.length ? "Syntax error." : undefined);
    if (!message) continue;
    result.push({ ...location(path, file, start), code, message });
    if (result.length >= maxResults) break;
  }
  return result;
}

export function languageQuery(
  files: readonly LanguageFile[],
  imports: ReadonlyMap<string, string>,
  at: LanguageLocation,
  kind: "definitions" | "references" | "diagnostics",
  signal: AbortSignal,
): LanguageLocation[] {
  signal.throwIfAborted();
  const scope = languageHost(files, imports, signal);
  const target = scope.resolve(at.path);
  if (!scope.relative(target)) return [];
  const service = ts.createLanguageService(scope.host);
  try {
    const program = service.getProgram();
    const file = program?.getSourceFile(target);
    if (!file || !program) return [];
    if (kind === "diagnostics") return diagnostics(service, file, at.path);
    const offset = position(file, at);
    if (offset === null) return [];
    const definitions = service
      .getDefinitionAtPosition(target, offset)
      ?.filter(
        (entry) =>
          !entry.unverified &&
          entry.kind !== ts.ScriptElementKind.alias &&
          scope.relative(entry.fileName),
      );
    if (!definitions?.length) return [];
    const declaration = definitions.length === 1 ? definitions[0] : undefined;
    const matches =
      kind === "definitions"
        ? definitions
        : service.getReferencesAtPosition(
            declaration?.fileName ?? target,
            declaration?.textSpan.start ?? offset,
          );
    const result: LanguageLocation[] = [];
    const seen = new Set<string>();
    for (const { fileName, textSpan } of matches ?? []) {
      signal.throwIfAborted();
      const path = scope.relative(fileName);
      const source = program.getSourceFile(fileName);
      const key = `${fileName}:${textSpan.start}`;
      if (!path || !source || seen.has(key)) continue;
      seen.add(key);
      result.push(location(path, source, textSpan.start));
      if (result.length >= maxResults) break;
    }
    return result;
  } finally {
    service.dispose();
  }
}
