import { execFile } from "node:child_process";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { fingerprint } from "@repo/contracts/operations";
import { filterSecrets } from "@repo/policy";
import { gitCommand } from "@repo/workspace";
import type { ToolWorkspace } from "../workspace.ts";
import { inspect, oid, requireConfig } from "./checkout.ts";

export type Destination =
  | { kind: "github"; repo: string; url: string; actor: string }
  | { kind: "local"; url: string; identity: string };

export function origin(root: string) {
  return inspect(root, "config", "--no-includes", "--get-all", "remote.origin.url");
}

const exec = promisify(execFile);
const userEnv = () => ({
  HOME: process.env.HOME,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  GH_PROMPT_DISABLED: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
  GH_HOST: "github.com",
});

export async function github(args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  try {
    const { stdout } = await exec("gh", ["api", "--hostname", "github.com", ...args], {
      cwd: "/",
      env: { PATH: process.env.PATH, ...userEnv() },
      timeout: 20000,
      signal,
      maxBuffer: 1024 * 1024,
      killSignal: "SIGKILL",
    });
    return stdout.trim();
  } catch {
    throw new Error("GitHub request failed. Check gh auth status and repository access.");
  }
}

function local(workspace: ToolWorkspace, url: string): Destination {
  const { root, protectedRoots } = workspace;
  if (
    !isAbsolute(url) ||
    url.length > 1024 ||
    /[\p{C}:]/u.test(url) ||
    filterSecrets(url) !== url ||
    [root, ...protectedRoots].some((dir) => url === dir || url.startsWith(`${dir}/`)) ||
    realpathSync(url) !== url
  )
    throw new Error("Use a canonical bare local origin outside the project.");
  const info = lstatSync(url, { bigint: true });
  if (
    !info.isDirectory() ||
    Number(info.uid) !== process.getuid?.() ||
    inspect(url, "rev-parse", "--is-bare-repository") !== "true" ||
    inspect(url, "rev-parse", "--absolute-git-dir") !== url
  )
    throw new Error("Local origin must be an owned bare Git repository.");
  requireConfig(url);
  return {
    kind: "local",
    url,
    identity: fingerprint([url, String(info.dev), String(info.ino), String(info.birthtimeNs)]),
  };
}

export async function destination(
  workspace: ToolWorkspace,
  url: string,
  signal: AbortSignal,
): Promise<Destination> {
  if (isAbsolute(url)) return local(workspace, url);
  const parsed =
    /^(https:\/\/github\.com\/|git@github\.com(?:-personal)?:|ssh:\/\/git@github\.com\/)([a-zA-Z0-9-]+)\/([a-zA-Z0-9._-]+?)(?:\.git)?$/.exec(
      url,
    );
  if (
    !parsed?.[2] ||
    !parsed[3] ||
    parsed[3].startsWith(".") ||
    url.length > 256 ||
    filterSecrets(url) !== url
  )
    throw new Error(
      "Use a single GitHub origin without embedded credentials or a local bare repository.",
    );
  const actor = await github(["user", "--jq", ".login"], signal);
  if (
    !/^[\w-]+$/.test(actor) ||
    (parsed[1] === "git@github.com-personal:" && actor.toLowerCase() !== parsed[2].toLowerCase())
  )
    throw new Error("Select the matching GitHub CLI account before publishing.");
  const repo = `${parsed[2]}/${parsed[3]}`;
  return { kind: "github", repo, url: `https://github.com/${repo}.git`, actor };
}

async function transport(
  dest: Destination,
  root: string,
  args: string[],
  signal: AbortSignal,
  env: Record<string, string>,
) {
  const spec = gitCommand(root, [
    "-c",
    "http.followRedirects=false",
    ...(dest.kind === "github" ? ["-c", "credential.helper=!gh auth git-credential"] : []),
    ...args,
  ]);
  const { stdout } = await exec("git", spec.cmd.slice(1), {
    cwd: root,
    signal,
    timeout: 30000,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
    env: {
      ...spec.env,
      ...(dest.kind === "github" ? userEnv() : {}),
      ...env,
      GIT_ALLOW_PROTOCOL: dest.kind === "github" ? "https" : "file",
    },
  });
  return stdout;
}

export async function heads(dest: Destination, signal: AbortSignal) {
  let output: string;
  try {
    output = await transport(
      dest,
      "/",
      ["ls-remote", "--symref", dest.url, "HEAD", "refs/heads/*"],
      signal,
      {},
    );
  } catch {
    throw new Error("Cannot verify the origin branches. Check remote access.");
  }
  const refs = new Map<string, string>();
  for (const line of output.split("\n")) {
    if (!line || line.startsWith("ref: ")) continue;
    const [hash, ref] = line.split("\t");
    if (!ref) throw new Error("Invalid remote branch.");
    refs.set(ref, oid.parse(hash));
  }
  return refs;
}

export function baseForPush(root: string, refs: Map<string, string>, branch: string, head: string) {
  const previous = refs.get(`refs/heads/${branch}`) ?? null;
  const base = previous ?? refs.get("HEAD") ?? null;
  if (previous === head) throw new Error("Already pushed. The origin branch is at HEAD.");
  let ancestor: string | null = null;
  if (base) {
    try {
      ancestor = oid.parse(inspect(root, "merge-base", base, head));
    } catch {
      throw new Error("Fetch origin and reconcile the branch history before publishing.");
    }
  }
  if (previous && ancestor !== previous)
    throw new Error("Push would rewrite remote history. Reconcile locally first.");
  return { previous, base, ancestor };
}

export async function push(
  dest: Destination,
  common: string,
  branch: string,
  head: string,
  previous: string | null,
  signal: AbortSignal,
) {
  const dir = mkdtempSync(join(tmpdir(), "harness-publish-"));
  try {
    const format = head.length === 64 ? "sha256" : "sha1";
    inspect(
      dir,
      "init",
      "--quiet",
      "--bare",
      "--template=",
      "--initial-branch=harness",
      `--object-format=${format}`,
    );
    const ref = `refs/heads/${branch}`;
    const receiver =
      dest.kind === "local"
        ? [
            `--receive-pack=git -c core.hooksPath=${devNull} -c core.fsmonitor=false -c receive.autogc=false receive-pack`,
          ]
        : [];
    await transport(
      dest,
      dir,
      [
        "push",
        "--no-verify",
        "--no-follow-tags",
        "--no-signed",
        "--recurse-submodules=no",
        ...receiver,
        `--force-with-lease=${ref}:${previous ?? ""}`,
        dest.url,
        `${head}:${ref}`,
      ],
      signal,
      { GIT_OBJECT_DIRECTORY: join(common, "objects") },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
