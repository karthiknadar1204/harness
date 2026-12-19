import { $ } from "bun";

const output = "dist/harness";
await $`${process.execPath} build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig src/main.ts --outfile ${output}`;

if (process.platform === "darwin") {
  const signature = await $`codesign --verify --strict ${output}`.quiet().nothrow();
  if (signature.exitCode !== 0) {
    await $`codesign --force --sign - ${output}`;
    await $`codesign --verify --strict ${output}`;
  }
}
