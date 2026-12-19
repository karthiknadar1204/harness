import { existsSync, statSync } from "node:fs";

export type ProcessResult = (
  | { kind: "completed"; exitCode: number; stdout: string; stderr: string }
  | {
      kind: "cancelled" | "timeout" | "output-limit" | "unavailable";
      exitCode: null;
      stdout: string;
      stderr: string;
    }
) & { signal?: string | null };

export function stopped(kind: "unavailable" | "cancelled"): ProcessResult {
  return { kind, exitCode: null, stdout: "", stderr: "" };
}

export type Limits = {
  timeoutMs: number;
  maxOutputBytes: number;
  signal: AbortSignal;
};

const socket = "/var/run/docker.sock";
const clients = ["/usr/bin/docker", "/usr/local/bin/docker", "/opt/homebrew/bin/docker"];

export function localDocker() {
  if (!statSync(socket, { throwIfNoEntry: false })?.isSocket()) return null;
  return clients.find((path) => existsSync(path)) ?? null;
}

export async function docker(
  client: string,
  args: string[],
  limits: Limits,
): Promise<ProcessResult> {
  const { signal, timeoutMs, maxOutputBytes } = limits;
  if (signal.aborted) return stopped("cancelled");
  const child = Bun.spawn([client, `--host=unix://${socket}`, ...args], {
    cwd: "/",
    env: { PATH: "/usr/bin:/bin", HOME: "/var/empty", DOCKER_CONFIG: "/var/empty" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let stop: "timeout" | "cancelled" | "output-limit" | null = null;
  let remaining = maxOutputBytes;
  function terminate(kind: "timeout" | "cancelled" | "output-limit") {
    if (stop !== null) return;
    stop = kind;
    child.kill("SIGKILL");
  }
  async function read(stream: ReadableStream<Uint8Array>) {
    const output = Buffer.alloc(maxOutputBytes);
    let offset = 0;
    for await (const bytes of stream) {
      if (stop !== null) break;
      const count = Math.min(remaining, bytes.length);
      output.set(bytes.subarray(0, count), offset);
      offset += count;
      remaining -= count;
      if (count < bytes.length) terminate("output-limit");
    }
    const text = new TextDecoder().decode(output.subarray(0, offset), { stream: true });
    if (Buffer.byteLength(text) <= offset) return text;
    return new TextDecoder().decode(Buffer.from(text).subarray(0, offset), { stream: true });
  }
  const abort = () => terminate("cancelled");
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => terminate("timeout"), timeoutMs);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      read(child.stdout),
      read(child.stderr),
    ]);
    if (stop !== null)
      return { kind: stop, exitCode: null, stdout, stderr, signal: child.signalCode };
    if (child.signalCode !== null) return { ...stopped("unavailable"), signal: child.signalCode };
    return { kind: "completed", exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}
