import { inspectWorkspace, preparePatch } from "../../packages/tools/src/index.ts";
import { readWorkspaceFile, replaceWorkspaceFile } from "../../packages/workspace/src/index.ts";
import { definition, expected, type Fixture } from "./fixture.ts";

const before = 'code === "SAVE10"';
const after = 'code.toUpperCase() === "SAVE10"';

export async function verifyFix(fixture: Fixture, paths: readonly string[], signal: AbortSignal) {
  const { workspace } = fixture;
  const inspected = [];
  for (const path of paths) {
    const result = await inspectWorkspace(
      workspace,
      { tool: "read", path, start: 1, end: 32 },
      signal,
    );
    if (result.truncated) throw new Error("Incomplete fixture read.");
    inspected.push({ path, result });
  }
  const targets = inspected.filter(({ result }) => result.text.includes(before));
  const [target] = targets;
  if (!target || targets.length !== 1)
    return { verified: false, reason: "No unique repair location", contributed: [] };

  const [edit] = preparePatch(
    workspace,
    [{ path: target.path, before, after }],
    target.result.files,
  );
  if (!edit?.before || !edit.after) throw new Error("Expected a single replacement.");
  const { root } = workspace;
  replaceWorkspaceFile(root, edit.path, edit.version, edit.after, edit.mode);
  const changed = await fixture.git("diff", "--name-only", "HEAD");
  if (changed !== definition) throw new Error("Unexpected edit in the benchmark.");
  const result = await fixture.check();
  const { version } = readWorkspaceFile(root, edit.path, 65536);
  replaceWorkspaceFile(root, edit.path, version, edit.before, edit.mode);
  if (await fixture.git("status", "--porcelain")) throw new Error("Fixture was not restored.");

  const verified = result.exit === 0 && result.uppercase && result.lowercase && result.delivery;
  return {
    verified,
    changed,
    result,
    contributed: verified ? expected.filter((path) => paths.includes(path)) : [],
  };
}
