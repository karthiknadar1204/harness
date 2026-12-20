import { isAbsolute, relative, resolve } from "node:path";
import { filterSecrets } from "@repo/policy";
import { source, type ToolWorkspace } from "@repo/tools";
import { getChangedPaths, workspaceIdentity } from "@repo/workspace";

const genericTerms = new Set(
  `about affect affected all and are call called caller callers calls can change changed changes
   class code could definition does each every explain file files find for from function functions
   have how implement in into is it its method of on or please project reference references repository
   search show symbol that the their them these this through those to use used using what when where
   which will with would`.split(/\s+/),
);

export function readableTarget(workspace: ToolWorkspace, path: string) {
  try {
    source(workspace, path);
    return true;
  } catch {
    return false;
  }
}

export function promptScope(workspace: ToolWorkspace, cwd: string, prompt: string) {
  const mentioned = new Set<string>();
  const terms = new Set<string>();
  let attempts = 0;
  const tokens = /@?(?:`[^`\n]+`|"[^"\n]+"|'[^'\n]+'|[^\s(),;[\]{}<>"'`]+)/gu;
  for (const [token] of prompt.matchAll(tokens)) {
    const ref = token
      .replace(/^@/, "")
      .replace(/^["'`]|["'`]$/g, "")
      .replace(/[.?!]+$/, "");
    const path = ref.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, "");
    if (token.startsWith("@") || /[/.]/.test(path)) {
      if (attempts++ >= 64 || isAbsolute(path) || path.includes(":") || path.includes("\\"))
        continue;
      const bases = path.startsWith(".") ? [cwd] : [workspace.root, cwd];
      const paths = new Set(bases.map((base) => relative(workspace.root, resolve(base, path))));
      const found = [...paths].find((name) => readableTarget(workspace, name));
      if (found) {
        mentioned.add(found);
        continue;
      }
      if (token.startsWith("@") || path.includes("/") || path.startsWith(".")) continue;
    }
    if (ref.startsWith("$") || ref === "REDACTED") continue;
    const explicit = token.startsWith("`");
    for (const [name] of ref.matchAll(/[\p{L}_][\p{L}\p{N}_]*/gu)) {
      if (terms.size >= 32) break;
      if (name.length > 128) continue;
      if (!explicit && (name.length < 2 || genericTerms.has(name.toLowerCase()))) continue;
      terms.add(name);
    }
  }
  return { mentioned: [...mentioned], terms: [...terms] };
}

export async function taskScope(
  workspace: ToolWorkspace,
  cwd: string,
  prompt: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { root, identity } = workspace;
  if (identity !== workspaceIdentity(root)) throw new Error("Workspace changed.");
  const { mentioned, terms } = promptScope(workspace, cwd, filterSecrets(prompt));
  const changed = new Set<string>();
  const paths = await getChangedPaths(root, signal);
  for (const [i, path] of paths.entries()) {
    if (changed.size >= 32) break;
    if (i % 16 === 15) await Bun.sleep(0);
    signal.throwIfAborted();
    if (readableTarget(workspace, path)) changed.add(path);
  }
  signal.throwIfAborted();
  if (identity !== workspaceIdentity(root)) throw new Error("Workspace changed.");
  return { changed: [...changed], mentioned, terms };
}
