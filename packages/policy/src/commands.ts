export function allowedCommand(command: string, args: readonly string[], files: readonly string[]) {
  if (command !== "bun") return false;
  if (args.length === 1 && args[0] === "--version") return files.length === 0;
  const entry =
    args.length === 1 ? args[0] : args.length === 2 && args[0] === "test" ? args[1] : undefined;
  if (!entry || !/^\.\/(?:[a-zA-Z0-9_-][\w.-]*\/)*[a-zA-Z0-9_-][\w.-]*\.[cm]?[jt]sx?$/.test(entry))
    return false;
  return files[0] === entry.slice(2) && new Set(files).size === files.length;
}
