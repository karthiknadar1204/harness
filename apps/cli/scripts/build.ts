import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { $ } from "bun";

export const targets = {
  "darwin-arm64": "bun-darwin-arm64",
  "darwin-x64": "bun-darwin-x64-baseline",
  "linux-arm64": "bun-linux-arm64",
  "linux-x64": "bun-linux-x64-baseline",
};

export type Target = keyof typeof targets;

export function target(value: string): Target {
  for (const name of Object.keys(targets)) if (name === value) return name as Target;
  throw new Error(`Unsupported target. Choose ${Object.keys(targets).join(", ")}.`);
}

export const host = `${process.platform}-${process.arch}`;

export async function compile(platform: Target, output: string) {
  const cli = dirname(import.meta.dir);
  await $`${process.execPath} build --compile --target=${targets[platform]} --no-compile-autoload-dotenv --no-compile-autoload-bunfig src/main.ts --outfile ${output}`.cwd(
    cli,
  );

  if (process.platform === "darwin" && platform.startsWith("darwin-")) {
    const signature = await $`codesign --verify --strict ${output}`.quiet().nothrow();
    if (signature.exitCode !== 0) {
      await $`codesign --force --sign - ${output}`;
      await $`codesign --verify --strict ${output}`;
    }
  }
}

if (import.meta.main) {
  const directory = resolve(import.meta.dir, "../dist");
  await mkdir(directory, { recursive: true });
  const stage = await mkdtemp(join(directory, ".build-"));
  try {
    const binary = join(stage, "harness");
    await compile(target(host), binary);
    await rename(binary, join(directory, "harness"));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
