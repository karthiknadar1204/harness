import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Target, target, targets } from "../../apps/cli/scripts/build.ts";
import { assetName, output } from "./assets.ts";

export async function checksums(directory: string, platforms: Target[]) {
  const lines: string[] = [];
  for (const platform of platforms.toSorted()) {
    const filename = assetName(platform);
    const archive = join(directory, filename);
    const info = await lstat(archive);
    if (!info.isFile() || !info.size) throw new Error(`Invalid asset ${filename}`);
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(archive)) digest.update(chunk);
    lines.push(`${digest.digest("hex")}  ${filename}\n`);
  }
  await writeFile(join(directory, "SHA256SUMS"), lines.join(""));
}

if (import.meta.main) {
  await checksums(process.argv[2] ?? output, Object.keys(targets).map(target));
}
