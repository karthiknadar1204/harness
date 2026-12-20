import ts from "typescript-engine";
import { visiblePath } from "../evidence.ts";
import { standardLibrary } from "./library.js";

export type LanguageFile = { path: string; text: string };

const library = "/library.d.ts";
const root = "/project";
const options: ts.CompilerOptions = {
  allowJs: true,
  allowImportingTsExtensions: true,
  checkJs: true,
  jsx: ts.JsxEmit.Preserve,
  module: ts.ModuleKind.ESNext,
  moduleDetection: ts.ModuleDetectionKind.Force,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  noEmit: true,
  skipLibCheck: true,
  strict: true,
  target: ts.ScriptTarget.ES2022,
  types: [],
  typeRoots: [],
};

export function languageHost(
  files: readonly LanguageFile[],
  imports: ReadonlyMap<string, string>,
  signal: AbortSignal,
) {
  if (files.length > 256) throw new RangeError("Too many sources for language analysis.");
  const snapshots = new Map<string, string>();
  let bytes = 0;
  for (const { path, text } of files) {
    signal.throwIfAborted();
    bytes += Buffer.byteLength(text);
    if (bytes > 2 * 1024 * 1024) throw new RangeError("Language sources exceed 2 MiB.");
    if (!visiblePath(path) || !/\.(?:[mc]?[jt]s|[jt]sx)$/.test(path)) continue;
    const name = `${root}/${path}`;
    if (snapshots.has(name)) throw new Error("Duplicate language source.");
    snapshots.set(name, text);
  }
  const read = (name: string) => (name === library ? standardLibrary : snapshots.get(name));
  const paths = Object.fromEntries([...imports].map(([name, path]) => [name, [`${root}/${path}`]]));
  const settings = { ...options, paths };
  const deadline = performance.now() + 5000;
  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => settings,
    getCurrentDirectory: () => root,
    getDefaultLibFileName: () => library,
    getProjectVersion: () => "1",
    getScriptVersion: () => "1",
    getScriptFileNames: () => [...snapshots.keys()],
    getScriptSnapshot(name) {
      signal.throwIfAborted();
      const text = read(name);
      if (text !== undefined) return ts.ScriptSnapshot.fromString(text);
    },
    getCancellationToken: () => ({
      isCancellationRequested: () => signal.aborted || performance.now() >= deadline,
    }),
    useCaseSensitiveFileNames: () => true,
    fileExists: (name) => read(name) !== undefined,
    readFile: read,
    readDirectory: () => [],
    getDirectories: () => [],
  };
  return {
    host,
    resolve: (path: string) => `${root}/${path}`,
    relative: (name: string) => (snapshots.has(name) ? name.slice(root.length + 1) : null),
  };
}
