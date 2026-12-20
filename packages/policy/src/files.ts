import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fingerprint } from "@repo/contracts/operations";
import { readWorkspaceFile } from "@repo/workspace";
import ignore from "ignore";

const privateNames = new Set([
  ".git",
  ".svn",
  ".hg",
  ".git-credentials",
  ".gitconfig",
  ".netrc",
  "_netrc",
  ".ssh",
  ".gnupg",
  ".pki",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".terraform",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pypirc",
  ".pgpass",
  ".my.cnf",
  ".harness",
  ".codex",
  ".claude",
  ".cursor",
  ".cache",
  ".config",
  ".local",
  ".bash_history",
  ".zsh_history",
  ".python_history",
  ".envrc",
  ".vercel",
]);
const privateFiles =
  /(?:^|[._-])(?:env|credentials?|secrets?|private[_-]?key|service[_-]?account|id_(?:rsa|dsa|ecdsa|ed25519))(?:[._-]|$)|\.(?:pem|key|p12|pfx|jks|kdbx|keystore|tfstate|db|sqlite3?)(?:[.-]|$)/;

function folded(path: string) {
  return path.normalize("NFKC").toLowerCase();
}

function storagePath(path: string) {
  if (!isAbsolute(path)) throw new Error("Expected an absolute storage location.");
  let existing = resolve(path);
  while (true) {
    try {
      return join(realpathSync.native(existing), relative(existing, path));
    } catch (error) {
      const parent = dirname(existing);
      if (!missing(error) || existing === parent)
        throw new Error("Cannot verify protected storage.");
      existing = parent;
    }
  }
}

function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function requirePublicPath(
  root: string,
  path: string,
  storage: readonly string[],
  directory: boolean,
) {
  const parts = directory && path === "." ? [] : path.split("/");
  if (
    !isAbsolute(root) ||
    path.length > 4096 ||
    parts.length > 32 ||
    !path.isWellFormed() ||
    /[\\:\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) ||
    parts.some((part) => !part || part === "." || part === ".." || Buffer.byteLength(part) > 255)
  )
    throw new Error("Invalid workspace path.");
  const location = folded(join(root, path));
  if (location.split("/").some((part) => privateNames.has(part) || privateFiles.test(part))) {
    throw new Error("Protected file.");
  }
  for (const parent of storage) {
    if (location === parent || location.startsWith(`${parent}/`) || parent === "/")
      throw new Error("Protected storage.");
  }
  return parts;
}

function optionalPolicyFile(root: string, path: string) {
  try {
    return readWorkspaceFile(root, path, 65536);
  } catch (error) {
    if (missing(error)) return null;
    throw new Error("Cannot verify workspace ignore rules.");
  }
}

function gitDirectory(
  root: string,
  path: string,
  base: string,
  pointer: string,
  storage: string[],
) {
  const folder = relative(root, resolve(base, pointer));
  if (folder === ".." || folder.startsWith("../")) return null;
  const tail = pointer.replace(/^(?:\.\.\/)+/, "");
  if (!folder || tail.split("/").includes("..")) throw new Error("Unverified Git directory.");
  const metadata = folded(folder);
  const target = folded(path);
  if (target === metadata || target.startsWith(`${metadata}/`))
    throw new Error("Protected Git metadata.");
  readWorkspaceFile(root, join(folder, "HEAD"), 4096);
  storage.push(folded(join(root, folder)));
  return folder;
}

function gitExcludes(root: string, path: string, versions: string[], storage: string[]) {
  const marker = lstatSync(join(root, ".git"), { throwIfNoEntry: false });
  if (!marker) return null;
  let directory: string | null = ".git";
  if (!marker.isDirectory()) {
    const file = readWorkspaceFile(root, ".git", 65536);
    const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(file.text)?.[1];
    if (!pointer) throw new Error("Invalid Git pointer.");
    directory = gitDirectory(root, path, root, pointer, storage);
    versions.push(file.version);
    if (!directory) return null;
  }
  const common = optionalPolicyFile(root, join(directory, "commondir"));
  if (common) {
    const pointer = /^([^\r\n]+)\r?\n?$/.exec(common.text)?.[1];
    if (!pointer) throw new Error("Invalid Git common directory.");
    directory = gitDirectory(root, path, join(root, directory), pointer, storage);
    versions.push(common.version);
    if (!directory) return null;
  }
  const info = lstatSync(join(root, directory, "info"), { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isDirectory()) throw new Error("Invalid Git info directory.");
  return join(directory, "info/exclude");
}

function readRules(root: string, path: string, depth: number) {
  const file = optionalPolicyFile(root, path);
  if (!file) return null;
  const patterns = file.text.replace(/^\uFEFF/u, "").split(/\r?\n/);
  if (
    patterns.length > 2048 ||
    patterns.some(
      (line) =>
        !line.startsWith("#") && (line.length > 1024 || (line.match(/\*+/g)?.length ?? 0) > 4),
    )
  )
    throw new Error("Ignore rules exceed limits.");
  return {
    depth,
    version: file.version,
    sensitive: ignore({ ignorecase: false }).add(patterns),
    insensitive: ignore({ ignorecase: true }).add(patterns),
  };
}

type Rules = NonNullable<ReturnType<typeof readRules>>;

function requireIncluded(rules: Rules[], parts: string[], depth: number, directory: boolean) {
  const suffix = directory ? "/" : "";
  for (const mode of ["sensitive", "insensitive"] as const) {
    let ignored = false;
    for (const rule of rules) {
      const target = parts.slice(rule.depth, depth + 1).join("/") + suffix;
      const result = rule[mode].test(target);
      if (result.ignored || result.unignored) ignored = result.ignored;
    }
    if (ignored) throw new Error("Workspace path is ignored.");
  }
}

function readPolicy(
  root: string,
  path: string,
  protectedRoots: readonly string[],
  directory: boolean,
) {
  const storage = protectedRoots.map((entry) => folded(storagePath(entry)));
  const parts = requirePublicPath(root, path, storage, directory);
  const versions: string[] = [];
  const groups: Rules[][] = [];
  const exclude = gitExcludes(root, path, versions, storage);
  for (const name of [".gitignore", ".ignore"]) {
    const rules: Rules[] = [];
    if (name === ".gitignore" && exclude) {
      const file = readRules(root, exclude, 0);
      if (file) rules.push(file);
    }
    const levels = parts.length + (directory ? 1 : 0);
    for (let depth = 0; depth < levels; depth++) {
      const file = readRules(root, join(...parts.slice(0, depth), name), depth);
      if (file) rules.push(file);
      if (depth < parts.length) requireIncluded(rules, parts, depth, depth + 1 < levels);
    }
    versions.push(...rules.map((rule) => rule.version));
    groups.push(rules);
  }
  return { version: fingerprint(versions), storage, groups };
}

export function checkFile(root: string, path: string, protectedRoots: readonly string[]) {
  return readPolicy(root, path, protectedRoots, false).version;
}
export function checkDirectory(root: string, path: string, protectedRoots: readonly string[]) {
  return readPolicy(root, path, protectedRoots, true).version;
}

export function directoryPolicy(root: string, path: string, protectedRoots: readonly string[]) {
  const { version, storage, groups } = readPolicy(root, path, protectedRoots, true);
  const stat = lstatSync(join(root, path), { bigint: true });
  if (!stat.isDirectory()) throw new Error("Workspace directory changed.");
  const revision = [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs].join(":");
  return {
    path,
    version: fingerprint([version, storage, revision]),
    checkFile(child: string) {
      if (dirname(child) !== path) throw new Error("File is outside the checked directory.");
      const parts = requirePublicPath(root, child, storage, false);
      for (const rules of groups) requireIncluded(rules, parts, parts.length - 1, false);
    },
  };
}
