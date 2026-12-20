import { mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { $ } from "bun";
import { version } from "../../apps/cli/package.json";
import type { Target } from "../../apps/cli/scripts/build.ts";

export const output = resolve(import.meta.dir, "../../dist/release");

export function assetName(platform: Target) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid release version.");
  return `harness-${version}-${platform}.tar.gz`;
}

export async function pack(platform: Target, directory: string) {
  await mkdir(output, { recursive: true });
  const path = join(output, assetName(platform));
  const temp = `${path}.${crypto.randomUUID()}`;
  try {
    await $`tar --no-xattrs -czf ${temp} -C ${directory} harness`.env({
      ...process.env,
      COPYFILE_DISABLE: "1",
    });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
  console.log(path);
}
