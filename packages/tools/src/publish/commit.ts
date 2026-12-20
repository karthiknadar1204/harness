import { fingerprint } from "@repo/contracts/operations";
import { z } from "zod";
import type { ActionResult } from "../action.ts";
import type { ToolWorkspace } from "../workspace.ts";
import { committed, staged } from "./changes.ts";
import { author, branch, digest, git, inspect, oid, repository, subject } from "./checkout.ts";

export const commitReceipt = z.strictObject({
  tool: z.literal("commit"),
  project: digest,
  branch,
  parent: oid.nullable(),
  changes: digest,
  author: digest,
  message: digest,
});

type Receipt = z.infer<typeof commitReceipt>;

function matches(workspace: ToolWorkspace, hash: string, expected: Receipt) {
  const [parents, name, email, body] = inspect(
    workspace.root,
    "log",
    "-1",
    "--format=%P%x00%an%x00%ae%x00%B",
    hash,
    "--",
  ).split("\0");
  return (
    (parents || null) === expected.parent &&
    fingerprint({ name, email }) === expected.author &&
    fingerprint(body?.trim() ?? "") === expected.message &&
    committed(workspace, hash).digest === expected.changes
  );
}

export function reconcileCommit(workspace: ToolWorkspace, expected: Receipt): ActionResult {
  const hash =
    inspect(workspace.root, "rev-parse", "--revs-only", `refs/heads/${expected.branch}`) || null;
  if (hash === expected.parent)
    return { status: "failed", text: "The reviewed commit was not applied." };
  if (hash) {
    const range = expected.parent ? `${expected.parent}..${hash}` : hash;
    const candidate = inspect(
      workspace.root,
      "rev-list",
      "--first-parent",
      "--reverse",
      "--max-count=100",
      range,
      "--",
    ).split("\n")[0];
    if (candidate && matches(workspace, oid.parse(candidate), expected))
      return { status: "completed", text: `Committed ${candidate} on ${expected.branch}.` };
  }
  return { status: "failed", text: "Branch changed. Inspect git log before another commit." };
}

export function planCommit(workspace: ToolWorkspace, raw: string) {
  const { root } = workspace;
  const { project, branch, head } = repository(workspace);
  const message = subject(raw);
  const identity = author(root);
  const selection = staged(workspace);
  const receipt = commitReceipt.parse({
    tool: "commit",
    project,
    branch,
    parent: head,
    changes: selection.digest,
    author: fingerprint(identity),
    message: fingerprint(message),
  });
  return {
    receipt,
    paths: selection.paths,
    network: false,
    lines: [
      `Commit staged files on ${branch} · local only`,
      `Parent  ${head ?? "initial commit"}`,
      `Author  ${identity.name} <${identity.email}>`,
      `Message  ${message}`,
      `Selection  ${selection.digest}`,
    ],
    async execute(signal: AbortSignal) {
      signal.throwIfAborted();
      const tree = oid.parse(inspect(root, "write-tree"));
      const hash = oid.parse(
        git(
          root,
          ["commit-tree", "--no-gpg-sign", tree, ...(head ? ["-p", head] : []), "-m", message],
          {
            GIT_AUTHOR_NAME: identity.name,
            GIT_AUTHOR_EMAIL: identity.email,
            GIT_COMMITTER_NAME: identity.name,
            GIT_COMMITTER_EMAIL: identity.email,
          },
        ).trim(),
      );
      if (!matches(workspace, hash, receipt) || repository(workspace).branch !== branch)
        throw new Error("Staged files or branch changed.");
      signal.throwIfAborted();
      inspect(
        root,
        "update-ref",
        "--no-deref",
        `refs/heads/${branch}`,
        hash,
        head ?? "0".repeat(hash.length),
      );
    },
  };
}
