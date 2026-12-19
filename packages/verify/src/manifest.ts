import { basename } from "node:path";
import { fingerprint } from "@repo/contracts/operations";
import { checkFile, filterSecrets } from "@repo/policy";
import type { ToolWorkspace } from "@repo/tools";
import { readWorkspaceFile } from "@repo/workspace";
import JSON5 from "json5";
import { z } from "zod";
import { CopyError } from "./candidate.ts";
import { packageSchema } from "./install.ts";

type Package = z.output<typeof packageSchema>;
const dependencies = z.record(z.string(), z.string()).optional();
const manifest = z.object({
  dependencies,
  devDependencies: dependencies,
});
const lockfile = z.object({
  lockfileVersion: z.literal(1),
  workspaces: z.object({ "": manifest }),
  packages: z.record(z.string(), z.unknown()),
});
const entry = z.tuple([z.string(), z.string(), z.strictObject({}), z.string()]);

function load(workspace: ToolWorkspace, path: string) {
  const { root, protectedRoots } = workspace;
  const policy = checkFile(root, path, protectedRoots);
  const file = readWorkspaceFile(root, path, 256 * 1024);
  if (policy !== checkFile(root, path, protectedRoots))
    throw new CopyError("Package permissions changed.");
  return { text: file.text, version: fingerprint([file.version, policy]) };
}

function declarations(workspace: ToolWorkspace) {
  try {
    const packageFile = load(workspace, "package.json");
    const lockFile = load(workspace, "bun.lock");
    const project = manifest.parse(JSON.parse(packageFile.text));
    const lock = lockfile.parse(JSON5.parse(lockFile.text));
    return { project, lock, stamp: fingerprint([packageFile.version, lockFile.version]) };
  } catch {
    throw new CopyError(
      "External dependencies require a readable package.json and Bun v1 text lockfile.",
    );
  }
}

function pin(input: ReturnType<typeof declarations>, name: string) {
  const { project, lock } = input;
  const sections = (["dependencies", "devDependencies"] as const).filter((key) =>
    Object.hasOwn(project[key] ?? {}, name),
  );
  const kind = sections[0];
  const range = kind && project[kind]?.[name];
  const record = entry.safeParse(lock.packages[name]);
  if (
    sections.length !== 1 ||
    !kind ||
    !range ||
    !packageSchema.shape.version.safeParse(range.replace(/^[~^]/, "")).success ||
    lock.workspaces[""][kind]?.[name] !== range ||
    !record.success
  )
    throw new CopyError(
      "Only declared, locked dependencies without other packages or scripts are supported.",
    );
  const [identifier, registry, , integrity] = record.data;
  const version = identifier.slice(name.length + 1);
  const result = packageSchema.safeParse({ name, version, integrity });
  if (
    !result.success ||
    identifier !== `${name}@${version}` ||
    !Bun.semver.satisfies(version, range) ||
    filterSecrets(name) !== name ||
    ![
      "",
      "https://registry.npmjs.org/",
      "https://registry.npmjs.org",
      `https://registry.npmjs.org/${name}/-/${basename(name)}-${version}.tgz`,
    ].includes(registry)
  )
    throw new CopyError(
      "Only direct npm packages pinned to a public version and SHA-512 integrity are supported.",
    );
  return result.data;
}

export function requiredPackages(workspace: ToolWorkspace, changed: string[]) {
  let input: ReturnType<typeof declarations> | undefined;
  const packages = new Map<string, Package>();
  function include(imports: Set<string>) {
    if (!imports.size) return;
    if (changed.some((file) => ["package.json", "bun.lock"].includes(file.toLowerCase())))
      throw new CopyError("Package files changed in the selected edits. Installation disabled.");
    const names = [...imports].filter((name) => !packages.has(name));
    if (packages.size + names.length > 4)
      throw new CopyError("Verification supports at most four external packages.");
    input ??= declarations(workspace);
    const source = input;
    const additions = names.map((name) => pin(source, name));
    for (const item of additions) packages.set(item.name, item);
  }
  return {
    include,
    packages,
    get stamp() {
      return input?.stamp ?? null;
    },
  };
}
