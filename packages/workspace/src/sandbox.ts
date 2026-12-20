import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { docker, type Limits, localDocker, type ProcessResult, stopped } from "./process.ts";

export const sandboxImage =
  "oven/bun@sha256:3da1c52799fc527af4c5969876734cbaddbf3e49479c601cfebdb0d7cbcc61b4";

export async function sandboxAvailable() {
  try {
    const client = localDocker();
    if (!client) return false;
    const result = await docker(client, ["image", "inspect", "--format={{.Id}}", sandboxImage], {
      timeoutMs: 2000,
      maxOutputBytes: 4096,
      signal: new AbortController().signal,
    });
    return result.exitCode === 0 && /^sha256:[a-f0-9]{64}$/.test(result.stdout.trim());
  } catch {
    return false;
  }
}

type InputFile = { path: string; text: string };
type SandboxRequest = Limits & { command: string; args: string[]; files: InputFile[] };

function validRequest({ command, args, files, timeoutMs, maxOutputBytes }: SandboxRequest) {
  if (command !== "bun" || args.length > 128 || files.length > 32) return false;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) return false;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 1024 * 1024)
    return false;
  if (args.some((arg) => arg.includes("\0")) || Buffer.byteLength(args.join(" ")) > 65536)
    return false;
  let remaining = 1024 * 1024;
  for (const { path, text } of files) {
    if (path.length > 4096 || path.includes("\\") || path.includes("\0")) return false;
    if (path.split("/").some((part) => !part || part === "." || part === "..")) return false;
    remaining -= Buffer.byteLength(text);
    if (remaining < 0) return false;
  }
  return true;
}

function snapshot(path: string, files: InputFile[]) {
  mkdirSync(path);
  chmodSync(path, 0o755);
  for (const file of files) {
    const target = join(path, file.path);
    mkdirSync(dirname(target), { recursive: true });
    for (let parent = dirname(target); parent !== path; parent = dirname(parent)) {
      chmodSync(parent, 0o755);
    }
    writeFileSync(target, file.text, { flag: "wx" });
    chmodSync(target, 0o444);
  }
}

function sandboxArguments(name: string, directory: string, request: SandboxRequest) {
  return [
    "create",
    "--rm",
    "--name",
    name,
    "--pull=never",
    "--network=none",
    "--ipc=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--user=65534:65534",
    "--memory=256m",
    "--memory-swap=256m",
    "--cpus=1",
    "--pids-limit=64",
    "--ulimit=core=0",
    "--ulimit=nofile=256:256",
    "--init",
    "--log-driver=none",
    "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=32m",
    "--env=HOME=/tmp",
    `--mount=type=bind,source=${directory},target=/workspace,readonly,bind-recursive=disabled`,
    "--workdir=/workspace",
    "--entrypoint=/usr/bin/timeout",
    sandboxImage,
    "--signal=KILL",
    String(Math.ceil(request.timeoutMs / 1000) + 2),
    "/usr/local/bin/bun",
    ...request.args,
  ];
}

async function removeContainer(client: string, name: string, signal: AbortSignal) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const cleanup = await docker(client, ["rm", "--force", name], {
      timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())),
      maxOutputBytes: 4096,
      signal,
    });
    if (cleanup.exitCode === 0 || cleanup.stderr.includes(`No such container: ${name}`))
      return true;
    if (!cleanup.stderr.includes(`removal of container ${name} is already in progress`))
      return false;
    await Bun.sleep(50);
  }
  return false;
}

async function isolated(
  client: string,
  directory: string,
  request: SandboxRequest,
): Promise<ProcessResult> {
  const name = `harness-sandbox-${randomUUID()}`;
  const setup = { timeoutMs: 30_000, maxOutputBytes: 4096, signal: new AbortController().signal };
  const limits = {
    timeoutMs: request.timeoutMs,
    maxOutputBytes: request.maxOutputBytes,
    signal: request.signal,
  };
  async function start() {
    const created = await docker(client, sandboxArguments(name, directory, request), setup);
    if (limits.signal.aborted) return stopped("cancelled");
    if (created.exitCode !== 0 || !/^[a-f0-9]{64}\n?$/.test(created.stdout))
      return stopped("unavailable");
    const result = await docker(client, ["start", "--attach", created.stdout.trim()], limits);
    if (result.kind !== "completed" || result.exitCode === 0) return result;
    const failed =
      /^(?:Error response from daemon|Error: failed to start|docker:|Cannot connect to the Docker daemon|failed to connect to)/i;
    return result.exitCode === 125 || failed.test(result.stderr) ? stopped("unavailable") : result;
  }
  const result = await start().catch(() => stopped("unavailable"));
  return (await removeContainer(client, name, setup.signal)) ? result : stopped("unavailable");
}

export async function runSandbox(request: SandboxRequest): Promise<ProcessResult> {
  if (request.signal.aborted) return stopped("cancelled");
  try {
    if (!validRequest(request)) return stopped("unavailable");
    const client = localDocker();
    if (!client) return stopped("unavailable");
    const base = mkdtempSync(join(realpathSync("/tmp"), "harness-sandbox-"));
    try {
      const directory = join(base, "source");
      snapshot(directory, request.files);
      return await isolated(client, directory, request);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  } catch {
    return stopped("unavailable");
  }
}
