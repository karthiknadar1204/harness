import { fingerprint } from "@repo/contracts/operations";
import { lockWorkspace } from "@repo/workspace";
import { z } from "zod";
import type { ActionResult, ReviewedAction } from "./action.ts";
import { outgoing, pullFiles, staged, stagedPatch } from "./publish/changes.ts";
import { branch, digest, oid, repository, subject } from "./publish/checkout.ts";
import { commitReceipt, planCommit, reconcileCommit } from "./publish/commit.ts";
import { baseForPush, destination, heads, origin, push } from "./publish/remote.ts";
import { createPull, findPull } from "./pull-request.ts";
import type { ToolWorkspace } from "./workspace.ts";

type Request =
  | { tool: "commit"; message: string }
  | { tool: "push" }
  | { tool: "pr"; base: string; title: string };
const remote = { project: digest, branch, head: oid, destination: digest };
const receipt = z.discriminatedUnion("tool", [
  commitReceipt,
  z.strictObject({
    ...remote,
    tool: z.literal("push"),
    previous: oid.nullable(),
    base: oid.nullable(),
  }),
  z.strictObject({ ...remote, tool: z.literal("pr"), base: branch, baseHead: oid, title: digest }),
]);

export function stagedDiff(workspace: ToolWorkspace) {
  repository(workspace);
  const selection = staged(workspace);
  return `Staged changes · ${selection.digest}\n${stagedPatch(workspace)}`;
}

async function plan(workspace: ToolWorkspace, input: Request, signal: AbortSignal) {
  signal.throwIfAborted();
  if (input.tool === "commit") return planCommit(workspace, input.message);
  const { project, common, branch: name, head } = repository(workspace);
  if (!head) throw new Error("Create a commit before publishing.");
  const url = origin(workspace.root);
  const dest = await destination(workspace, url, signal);
  if (input.tool === "pr" && dest.kind !== "github")
    throw new Error("Pull requests require a GitHub origin.");
  const refs = await heads(dest, signal);
  const target = { project, branch: name, head, destination: fingerprint({ url, dest }) };
  function verifyCheckout() {
    const latest = repository(workspace);
    if (
      latest.head !== head ||
      latest.project !== project ||
      latest.branch !== name ||
      origin(workspace.root) !== url
    )
      throw new Error("Checkout or origin changed.");
  }
  const lines = [`Branch  ${name} · ${head}`, `Origin  ${dest.url}`];
  if (dest.kind === "github") lines.push(`GitHub account  ${dest.actor}`);
  if (input.tool === "push") {
    const { previous, base, ancestor } = baseForPush(workspace.root, refs, name, head);
    const files = outgoing(workspace, ancestor, head);
    return {
      receipt: { ...target, tool: "push" as const, previous, base },
      paths: files.paths,
      network: dest.kind === "github",
      lines: [
        ...lines,
        `Push  ${files.commits} commits to refs/heads/${name}`,
        `Remote  ${previous ?? "new branch"}`,
        `Base  ${base ?? "empty"}`,
      ],
      execute: (signal: AbortSignal) => {
        verifyCheckout();
        return push(dest, common, name, head, previous, signal);
      },
    };
  }
  if (dest.kind !== "github") throw new Error("Select a GitHub repository.");
  const base = branch.parse(input.base);
  const title = subject(input.title);
  const baseHead = refs.get(`refs/heads/${base}`);
  if (!baseHead || base === name)
    throw new Error("Select a different, existing base branch on origin.");
  if (refs.get(`refs/heads/${name}`) !== head)
    throw new Error("Push the reviewed branch before opening a pull request.");
  const pr = { repo: dest.repo, branch: name, base, head };
  const prior = await findPull(pr, signal);
  if (prior) throw new Error(`Pull request already exists · ${prior}`);
  const files = pullFiles(workspace, baseHead, head);
  if (!files.paths.length) throw new Error("No changes against this base.");
  return {
    receipt: { ...target, tool: "pr" as const, base, baseHead, title: fingerprint(title) },
    paths: files.paths,
    network: true,
    lines: [...lines, `Pull request to  ${base} · ${baseHead}`, `Title  ${title}`],
    execute: async (signal: AbortSignal) => {
      const current = await heads(dest, signal);
      if (
        current.get(`refs/heads/${base}`) !== baseHead ||
        current.get(`refs/heads/${name}`) !== head
      )
        throw new Error("Remote branch changed.");
      verifyCheckout();
      await createPull(pr, title, signal);
    },
  };
}

const uncertain = {
  status: "uncertain",
  text: "Publication unconfirmed. Inspect /publish status before retrying.",
} as const;

export async function reconcileGitPublish(
  workspace: ToolWorkspace,
  recovery: string,
  signal: AbortSignal,
): Promise<ActionResult> {
  try {
    signal.throwIfAborted();
    const expected = receipt.parse(JSON.parse(recovery));
    if (repository(workspace).project !== expected.project) return uncertain;
    if (expected.tool === "commit") return reconcileCommit(workspace, expected);
    const url = origin(workspace.root);
    const dest = await destination(workspace, url, signal);
    if (fingerprint({ url, dest }) !== expected.destination) return uncertain;
    if (expected.tool === "push") {
      const refs = await heads(dest, signal);
      const current = refs.get(`refs/heads/${expected.branch}`);
      if (current === expected.head)
        return {
          status: "completed",
          text: `Pushed ${current} to ${dest.url} · ${expected.branch}.`,
        };
      return {
        status: "failed",
        text: "The origin branch does not match the reviewed commit. Check it before another push.",
      };
    }
    if (dest.kind !== "github") return uncertain;
    const pull = await findPull({ ...expected, repo: dest.repo }, signal);
    return pull
      ? { status: "completed", text: `Pull request · ${pull}` }
      : {
          status: "failed",
          text: "No matching pull request found. Review the remote before retrying.",
        };
  } catch {
    return uncertain;
  }
}

export async function prepareGitPublish(
  workspace: ToolWorkspace,
  input: Request,
  signal: AbortSignal,
): Promise<ReviewedAction> {
  const reviewed = await plan(workspace, input, signal);
  const recovery = JSON.stringify(receipt.parse(reviewed.receipt));
  const lines = [
    ...reviewed.lines,
    `Files  ${reviewed.paths.length}`,
    ...reviewed.paths.map((path) => JSON.stringify(path)),
  ];
  if (Buffer.byteLength(lines.join("\n")) > 32768)
    throw new Error("File list too large for review.");
  const digest = fingerprint({ lines, recovery });
  return {
    tool: input.tool,
    network: reviewed.network,
    lines,
    digest,
    recovery,
    async run(_id, signal) {
      if (!workspace.identity) return { status: "failed", text: "Workspace changed." };
      try {
        using _lock = lockWorkspace(workspace.root, workspace.identity);
        const next = await plan(workspace, input, signal);
        if (
          fingerprint(next.receipt) !== fingerprint(reviewed.receipt) ||
          fingerprint(next.paths) !== fingerprint(reviewed.paths)
        )
          throw new Error("Publication changed.");
        signal.throwIfAborted();
        try {
          await next.execute(signal);
        } catch {
          return uncertain;
        }
        return reconcileGitPublish(workspace, recovery, signal);
      } catch {
        return {
          status: "failed",
          text: "Publication cancelled or changed. Check the branch, destination and files before reviewing again.",
        };
      }
    },
  };
}
