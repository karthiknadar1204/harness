import { fingerprint } from "@repo/contracts/operations";
import { checkFile, filterSecrets } from "@repo/policy";
import { gitCommand } from "@repo/workspace";
import type { ToolWorkspace } from "../workspace.ts";
import { decode, inspect } from "./checkout.ts";

const options = [
  "--no-abbrev",
  "--no-renames",
  "--no-ext-diff",
  "--no-textconv",
  "--ignore-submodules=none",
];
const raw = [...options, "--raw", "-z"];
const maxBytes = 2 * 1024 * 1024;

function checkContent(root: string, ids: Set<string>) {
  if (!ids.size) return;
  const spec = gitCommand(root, ["cat-file", "--batch"]);
  const result = Bun.spawnSync({
    ...spec,
    env: { ...spec.env, GIT_NO_REPLACE_OBJECTS: "1" },
    stdin: Buffer.from(`${[...ids].join("\n")}\n`),
    maxBuffer: maxBytes,
  });
  if (!result.success || result.stderr.length || result.stdout.length >= maxBytes)
    throw new Error("Cannot check all published objects. Split the changes.");
  const data = result.stdout;
  let position = 0;
  for (const id of ids) {
    const end = data.indexOf("\n", position);
    const [hash, type, count] = data.toString("ascii", position, end).split(" ");
    const length = Number(count);
    if (
      end < 0 ||
      hash !== id ||
      type !== "blob" ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      data[end + 1 + length] !== 10
    )
      throw new Error("Cannot validate published contents.");
    const text = decode(data.subarray(end + 1, end + 1 + length));
    if (text.includes("\0") || filterSecrets(text) !== text)
      throw new Error("Publishing blocked. Review binary files or potential secrets.");
    position = end + length + 2;
  }
  if (position !== data.length) throw new Error("Unexpected Git object data.");
}

function changes(workspace: ToolWorkspace, data: string) {
  const fields = data.split("\0");
  const files = new Set<string>();
  const blobs = new Set<string>();
  const records = [];
  for (let i = 0; i < fields.length; i++) {
    const header = fields[i];
    if (!header) continue;
    const path = fields[++i];
    const match =
      /^:(?:100644|100755|000000) (?:100644|100755|000000) ([\da-f]{40,64}) ([\da-f]{40,64}) ([AMD])$/.exec(
        header,
      );
    if (!path || !match?.[2] || filterSecrets(path) !== path)
      throw new Error("Publishing requires regular files with resolved changes.");
    checkFile(workspace.root, path, workspace.protectedRoots);
    if (match[3] !== "D") blobs.add(match[2]);
    files.add(path);
    records.push([header, path]);
    if (files.size > 100 || records.length > 256)
      throw new Error("Too many changes to review. Split the publication.");
  }
  checkContent(workspace.root, blobs);
  return { paths: [...files].sort(), digest: fingerprint(records) };
}

export function staged(workspace: ToolWorkspace) {
  const selection = changes(workspace, inspect(workspace.root, "diff", "--cached", ...raw, "--"));
  if (!selection.paths.length) throw new Error("No staged changes. Stage the files in Git first.");
  return selection;
}

export function stagedPatch(workspace: ToolWorkspace) {
  const text = inspect(workspace.root, "diff", "--cached", ...options, "--no-color", "--");
  return filterSecrets(text).replace(/[^\P{C}\t\n]/gu, "�");
}

export function committed(workspace: ToolWorkspace, head: string) {
  return changes(
    workspace,
    inspect(workspace.root, "diff-tree", "--root", "--no-commit-id", "-r", ...raw, head, "--"),
  );
}

export function outgoing(workspace: ToolWorkspace, base: string | null, head: string) {
  const range = base ? `${base}..${head}` : head;
  const messages = inspect(workspace.root, "log", "--pretty=format:%B", "-z", range, "--");
  if (filterSecrets(messages) !== messages) throw new Error("Potential secret in commit messages.");
  const commits = messages.split("\0").length;
  if (commits > 100) throw new Error("Too many outgoing commits to review.");
  const files = changes(
    workspace,
    inspect(workspace.root, "log", "--pretty=format:", "--root", "-m", ...raw, range, "--"),
  );
  return { ...files, commits };
}

export function pullFiles(workspace: ToolWorkspace, base: string, head: string) {
  return changes(workspace, inspect(workspace.root, "diff", ...raw, `${base}...${head}`, "--"));
}
