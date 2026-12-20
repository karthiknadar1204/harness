import { existsSync } from "node:fs";
import { join } from "node:path";
import { filterSecrets } from "@repo/policy";
import { gitCommand, safeStatusConfig, verifiedProject, workspaceIdentity } from "@repo/workspace";
import { z } from "zod";
import type { ToolWorkspace } from "../workspace.ts";

export const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const branch = z
  .string()
  .max(240)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/)
  .refine(
    (value) =>
      value.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock")) &&
      !value.includes("..") &&
      !value.endsWith(".") &&
      filterSecrets(value) === value,
  );
export const digest = z.string().regex(/^[a-f0-9]{64}$/);

export function decode(value: Uint8Array) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
}

export function git(root: string, args: string[], env: Record<string, string>) {
  const spec = gitCommand(root, args);
  const result = Bun.spawnSync({
    ...spec,
    env: { ...spec.env, GIT_NO_REPLACE_OBJECTS: "1", ...env },
  });
  if (!result.success || result.stderr.length)
    throw new Error("Could not verify Git state. Check the repository and try again.");
  return decode(result.stdout);
}

export function inspect(root: string, ...args: string[]) {
  return git(root, args, {}).replace(/\n$/, "");
}

export function requireConfig(root: string) {
  const keys = inspect(root, "config", "--no-includes", "--null", "--name-only", "--list");
  if (
    !safeStatusConfig(keys) ||
    keys
      .split("\0")
      .some((key) =>
        /^(?:core\.(?:sshcommand|alternaterefscommand)|gpg\.|log\.showsignature|uploadpack\.|receive\.procreceiverefs|url\.|http\.|credential\.|remote\..*\.(?:pushurl|receivepack|uploadpack|proxy|mirror)|include(?:if)?\.)/i.test(
          key,
        ),
      )
  )
    throw new Error("Unsupported Git configuration for publishing.");
}

export function repository(workspace: ToolWorkspace) {
  const { root, identity } = workspace;
  if (!identity || workspaceIdentity(root) !== identity) throw new Error("Workspace changed.");
  const project = verifiedProject(root);
  if (!project) throw new Error("Publishing requires a verified Git checkout.");
  requireConfig(root);
  const dir = inspect(root, "rev-parse", "--absolute-git-dir");
  for (const path of [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-apply",
    "rebase-merge",
    "sequencer",
    "index.lock",
  ]) {
    if (existsSync(join(dir, path))) throw new Error("Finish the Git operation before publishing.");
  }
  const ref = inspect(root, "symbolic-ref", "HEAD");
  const name = branch.safeParse(ref.startsWith("refs/heads/") ? ref.slice(11) : "");
  if (!name.success) throw new Error("Check out a named branch before publishing.");
  const head = inspect(root, "rev-parse", "--revs-only", "HEAD");
  return {
    project: project.id,
    common: project.common,
    branch: name.data,
    head: head ? oid.parse(head) : null,
  };
}

export function subject(value: string) {
  if (
    !value.trim() ||
    Buffer.byteLength(value) > 240 ||
    /[\p{C}\p{Zl}\p{Zp}]/u.test(value) ||
    filterSecrets(value) !== value
  )
    throw new Error("Provide a short, single-line subject without secrets.");
  return value.trim();
}

function configured(root: string, key: string) {
  const spec = gitCommand(root, ["config", "--no-includes", "--get", key]);
  const local = Bun.spawnSync(spec);
  if (local.success) return decode(local.stdout).trim();
  if (local.exitCode !== 1) return "";
  const { GIT_CONFIG_GLOBAL: _, ...env } = spec.env;
  const user = Bun.spawnSync({
    ...spec,
    cmd: ["git", "config", "--global", "--no-includes", "--get", key],
    env: { ...env, HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME },
  });
  return user.success ? decode(user.stdout).trim() : "";
}

export function author(root: string) {
  const name = configured(root, "user.name");
  const email = configured(root, "user.email");
  if (!name || !/^[^@\s]+@[^@\s]+$/.test(email) || /[<>]/.test(name + email))
    throw new Error("Configure Git user.name and user.email before committing.");
  return { name: subject(name), email: subject(email) };
}
