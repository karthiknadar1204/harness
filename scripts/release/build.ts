import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { version } from "../../apps/cli/package.json";
import { compile, host, target } from "../../apps/cli/scripts/build.ts";
import { output, pack } from "./assets.ts";
import { checksums } from "./checksums.ts";

const args = process.argv.slice(2);
const platforms = [...new Set(args.length ? args : [host])].map(target);
for (const platform of platforms) {
  const directory = await mkdtemp(join(tmpdir(), "harness-release-"));
  try {
    const binary = join(directory, "harness");
    await compile(platform, binary);
    if (process.platform === "darwin" && platform.startsWith("darwin-")) {
      const entitlements = join(import.meta.dir, "entitlements.plist");
      await $`codesign --force --sign - --options runtime --identifier com.karthiknadar1204.harness --entitlements ${entitlements} ${binary}`;
      await $`codesign --verify --strict ${binary}`;
    }
    if (host === platform && (await $`${binary} --version`.text()) !== `harness ${version}\n`)
      throw new Error("The compiled version does not match the package.");
    await pack(platform, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
await checksums(output, platforms);
