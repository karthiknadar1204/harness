import { resolve } from "node:path";

export const executable = resolve(import.meta.dir, "../../dist/harness");

export function run(args: string[]) {
  const { stdout, stderr, exitCode } = Bun.spawnSync([executable, ...args], {
    stdin: "ignore",
    timeout: 5000,
  });
  return { stdout: stdout.toString(), stderr: stderr.toString(), exitCode };
}
