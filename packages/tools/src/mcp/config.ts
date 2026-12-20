import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { filterSecrets } from "@repo/policy";
import { readWorkspaceFile } from "@repo/workspace";
import { z } from "zod";

const server = z.strictObject({
  name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/),
  file: z.string().regex(/^[a-zA-Z0-9_-]{1,64}\.(?:ts|js|mjs)$/),
  description: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u),
});
const manifest = z
  .strictObject({ servers: z.array(server).max(32) })
  .refine(({ servers }) => new Set(servers.map(({ name }) => name)).size === servers.length);

function trustedFile(root: string, name: string, limit: number) {
  const stat = lstatSync(join(root, name));
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0
  )
    throw new Error("Private file required.");
  const { text, version } = readWorkspaceFile(root, name, limit);
  if (filterSecrets(text) !== text) throw new Error("Sensitive data.");
  return { text, version };
}

export function configuration(configDir: string, profile: string) {
  if (!isAbsolute(configDir) || !/^[a-zA-Z0-9_-]{1,64}$/.test(profile))
    throw new Error("Invalid MCP profile.");
  const root = join(configDir, "mcp", profile);
  try {
    for (const path of [configDir, join(configDir, "mcp"), root]) {
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) return { root, servers: [], version: null };
      if (
        !info.isDirectory() ||
        info.uid !== process.getuid?.() ||
        (info.mode & (path === root ? 0o077 : 0o022)) !== 0
      )
        throw new Error("Private directory required.");
    }
    if (!lstatSync(join(root, "servers.json"), { throwIfNoEntry: false }))
      return { root, servers: [], version: null };
    const { text, version } = trustedFile(root, "servers.json", 16384);
    const { servers } = manifest.parse(JSON.parse(text));
    return { root, servers, version };
  } catch {
    throw new Error("Check the private MCP profile directory (0700) and servers.json (0600).");
  }
}

export function serverSnapshot(configDir: string, profile: string, name: string) {
  const { root, servers, version } = configuration(configDir, profile);
  const entry = servers.find((server) => server.name === name);
  if (!entry) throw new Error("Unknown MCP server. See /tools.");
  try {
    const source = trustedFile(root, entry.file, 256 * 1024);
    return { entry, profile, version, source };
  } catch {
    throw new Error(
      "Use a private, self-contained MCP server file (0600, 256 KiB maximum) without credentials.",
    );
  }
}
