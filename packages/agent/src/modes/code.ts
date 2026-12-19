import type { Edit } from "@repo/contracts/generations";
import type { OperationKey } from "@repo/contracts/operations";
import { type Evidence, type ToolWorkspace, validateEdits } from "@repo/tools";

export function verifyProposal(
  workspace: ToolWorkspace,
  key: OperationKey,
  edits: Edit[],
  reads: readonly Evidence[],
  answer: { text: string; files: Evidence[] },
) {
  const paths = new Set(edits.map(({ path }) => path));
  const targets = reads.filter(({ path }) => paths.has(path));
  validateEdits(workspace, edits, targets);
  return {
    text: `Proposed changes only. No files written.\n${answer.text}\n\nPending approval. Review in the interactive terminal with /apply ${key}`,
    files: [...answer.files.filter(({ path }) => !paths.has(path)), ...targets],
    edits,
  };
}
