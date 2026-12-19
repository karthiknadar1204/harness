import { realpathSync } from "node:fs";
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

function requirePublicPath(root: string, path: string, protectedRoots: readonly string[]) {
  const parts = path.split("/");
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
  for (const directory of protectedRoots) {
    const parent = folded(storagePath(directory));
    if (location === parent || location.startsWith(`${parent}/`) || parent === "/")
      throw new Error("Protected storage.");
  }
  return parts;
}

function readRules(root: string, path: string) {
  try {
    const { text, version } = readWorkspaceFile(root, path, 65536);
    const patterns = text.replace(/^\uFEFF/u, "").split(/\r?\n/);
    if (
      patterns.length > 2048 ||
      patterns.some(
        (line) =>
          !line.startsWith("#") && (line.length > 1024 || (line.match(/\*+/g)?.length ?? 0) > 4),
      )
    ) {
      throw new Error("Ignore rules exceed limits.");
    }
    return { matcher: ignore().add(patterns), version };
  } catch (error) {
    if (missing(error)) return null;
    throw new Error("Cannot verify workspace ignore rules.");
  }
}

export function checkFile(root: string, path: string, protectedRoots: readonly string[]) {
  const parts = requirePublicPath(root, path, protectedRoots);
  const versions: string[] = [];
  for (const name of [".gitignore", ".ignore"]) {
    const rules: { depth: number; matcher: ignore.Ignore }[] = [];
    for (let depth = 0; depth < parts.length; depth++) {
      const file = readRules(root, join(...parts.slice(0, depth), name));
      if (file) {
        versions.push(file.version);
        rules.push({ depth, matcher: file.matcher });
      }
      const suffix = depth === parts.length - 1 ? "" : "/";
      let ignored = false;
      for (const rule of rules) {
        const target = parts.slice(rule.depth, depth + 1).join("/") + suffix;
        const result = rule.matcher.test(target);
        if (result.ignored || result.unignored) ignored = result.ignored;
      }
      if (ignored) throw new Error("Workspace path is ignored.");
    }
  }
  return fingerprint(versions);
}
