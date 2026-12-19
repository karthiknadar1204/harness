import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { type Catalogue, catalogueSchema } from "@repo/contracts/models";
import snapshot from "./snapshot.json" with { type: "json" };
import { fetchCatalogue } from "./vercel.ts";

const maxCacheBytes = 8 * 1024 * 1024;
const generationPattern = /^\d{13}-[a-f0-9]{64}\.json$/;

export function cacheDirectory() {
  const root = process.env.XDG_CACHE_HOME;
  return join(root && isAbsolute(root) ? root : join(homedir(), ".cache"), "harness");
}

export function bundledCatalogue(): Catalogue {
  return catalogueSchema.parse(snapshot);
}

async function privateDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error("The model cache directory must be private and owned by the current user.");
  }
}

async function directory(cacheDir: string, create: boolean) {
  if (!isAbsolute(cacheDir)) throw new Error("The model cache directory must be absolute.");
  const models = join(cacheDir, "models-v1");
  for (const path of [cacheDir, models]) {
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    await privateDirectory(path);
  }
  return models;
}

function generation(catalogue: Catalogue) {
  return `${catalogue.fetchedAt.toString().padStart(13, "0")}-${catalogue.revision}.json`;
}

async function generations(path: string) {
  const now = Date.now();
  const entries = await readdir(path).catch(() => []);
  return entries
    .filter((name) => generationPattern.test(name) && Number(name.slice(0, 13)) <= now)
    .sort()
    .reverse();
}

async function readGeneration(path: string, name: string) {
  const file = await open(
    join(path, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      info.size > maxCacheBytes
    )
      return null;
    const data = await file.readFile();
    const parsed = catalogueSchema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)),
    );
    return generation(parsed) === name ? parsed : null;
  } finally {
    await file.close();
  }
}

export async function readCatalogue(cacheDir: string) {
  const bundled = bundledCatalogue();
  const fallback = { source: "bundled", catalogue: bundled } as const;
  const path = await directory(cacheDir, false).catch(() => null);
  if (!path) return fallback;
  const now = Date.now();
  for (const name of await generations(path)) {
    const timestamp = Number(name.slice(0, 13));
    if (bundled.fetchedAt <= now && timestamp < bundled.fetchedAt) break;
    const catalogue = await readGeneration(path, name).catch(() => null);
    if (catalogue) return { source: "cache", catalogue } as const;
  }
  return fallback;
}

async function writeGeneration(path: string, catalogue: Catalogue) {
  const data = JSON.stringify(catalogue);
  if (Buffer.byteLength(data) > maxCacheBytes)
    throw new Error("Model catalogue is too large to cache.");
  const name = generation(catalogue);
  const temporary = join(path, `.${randomUUID()}.tmp`);
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, join(path, name));
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

export async function saveCatalogue(cacheDir: string, value: Catalogue) {
  const catalogue = catalogueSchema.parse(value);
  const current = await readCatalogue(cacheDir);
  const now = Date.now();
  if (
    catalogue.fetchedAt > now ||
    (current.catalogue.fetchedAt <= now && catalogue.fetchedAt < current.catalogue.fetchedAt)
  ) {
    throw new Error("Invalid or outdated model catalogue timestamp.");
  }
  const path = await directory(cacheDir, true);
  await writeGeneration(path, catalogue);
  const entries = await generations(path);
  if (entries.length <= 2) return;
  const saved = generation(catalogue);
  let retained = 0;
  for (const name of entries) {
    if (retained === 2) {
      await unlink(join(path, name)).catch(() => {});
    } else if (name === saved || (await readGeneration(path, name).catch(() => null))) {
      retained++;
    }
  }
}

export async function refreshCatalogue(cacheDir: string) {
  const catalogue = await fetchCatalogue();
  try {
    await saveCatalogue(cacheDir, catalogue);
    return { source: "network", catalogue } as const;
  } catch (error) {
    throw new Error("Could not save the updated model catalogue.", { cause: error });
  }
}
