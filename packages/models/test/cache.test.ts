import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Catalogue } from "@repo/contracts/models";
import { bundledCatalogue, readCatalogue, saveCatalogue } from "../src/catalogue/cache.ts";
import { normalizeCatalogue } from "../src/catalogue/normalize.ts";

const directories: string[] = [];
function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-cache-")));
  directories.push(home);
  const cacheDir = join(home, "harness");
  const models = join(cacheDir, "models-v1");
  function file(entry: Catalogue) {
    return join(models, `${entry.fetchedAt}-${entry.revision}.json`);
  }
  return { home, cacheDir, models, file };
}

afterEach(() => {
  for (const home of directories.splice(0)) rmSync(home, { recursive: true, force: true });
});

function catalogue(fetchedAt: number) {
  return normalizeCatalogue(
    { object: "list", data: [{ id: `creator/model-${fetchedAt}`, type: "language" }] },
    fetchedAt,
  );
}

test("offline reads make no writes and successful refreshes retain two private generations", async () => {
  const { cacheDir, models, file } = fixture();
  expect(await readCatalogue(cacheDir)).toEqual({
    source: "bundled",
    catalogue: bundledCatalogue(),
  });
  expect(existsSync(cacheDir)).toBe(false);
  const now = Date.now();
  for (const time of [now - 2, now - 1, now]) {
    const entry = catalogue(time);
    await saveCatalogue(cacheDir, entry);
    expect(statSync(file(entry)).mode & 0o777).toBe(0o600);
    expect(await readCatalogue(cacheDir)).toEqual({ source: "cache", catalogue: entry });
  }
  expect(statSync(models).mode & 0o777).toBe(0o700);
  expect(readdirSync(models)).toHaveLength(2);
});

test("bad timestamps, an empty model list and inconsistent metadata never replace the valid cache", async () => {
  const { cacheDir } = fixture();
  const entry = catalogue(Date.now());
  await saveCatalogue(cacheDir, entry);
  for (const invalid of [
    catalogue(entry.fetchedAt - 1),
    catalogue(entry.fetchedAt + 60_000),
    { ...entry, models: [] },
    { ...entry, revision: "0".repeat(64) },
  ]) {
    await expect(saveCatalogue(cacheDir, invalid)).rejects.toThrow();
    expect(await readCatalogue(cacheDir)).toEqual({ source: "cache", catalogue: entry });
  }
});

test("corrupt, oversized, incomplete and linked generations fall back to the newest valid data", async () => {
  const { cacheDir, home, models, file } = fixture();
  const now = Date.now();
  const prior = catalogue(now - 1);
  const recent = catalogue(now);
  await saveCatalogue(cacheDir, prior);
  await saveCatalogue(cacheDir, recent);
  writeFileSync(join(models, ".interrupted.tmp"), "{");
  for (const content of [
    "{",
    JSON.stringify(prior),
    JSON.stringify({ ...recent, models: [] }),
    " ".repeat(8 * 1024 * 1024 + 1),
  ]) {
    writeFileSync(file(recent), content);
    expect((await readCatalogue(cacheDir)).catalogue).toEqual(prior);
  }
  const other = join(home, "other");
  writeFileSync(other, JSON.stringify(recent), { mode: 0o600 });
  for (const link of [linkSync, symlinkSync]) {
    rmSync(file(recent));
    link(other, file(recent));
    expect((await readCatalogue(cacheDir)).catalogue).toEqual(prior);
  }
  chmodSync(file(prior), 0o644);
  expect((await readCatalogue(cacheDir)).source).toBe("bundled");
});

test("shared, linked and relative cache directories cannot receive refreshes", async () => {
  const { cacheDir, home } = fixture();
  const entry = catalogue(Date.now());
  const target = join(home, "other");
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, cacheDir);
  await expect(saveCatalogue(cacheDir, entry)).rejects.toThrow("private");
  expect(readdirSync(target)).toEqual([]);
  rmSync(cacheDir);
  mkdirSync(cacheDir, { mode: 0o755 });
  chmodSync(cacheDir, 0o755);
  await expect(saveCatalogue(cacheDir, entry)).rejects.toThrow("private");
  await expect(saveCatalogue("relative", entry)).rejects.toThrow("absolute");
});

test("a failed final rename removes staging files without deleting the previous catalogue", async () => {
  const { cacheDir, models, file } = fixture();
  const now = Date.now();
  const current = catalogue(now - 1);
  const next = catalogue(now);
  await saveCatalogue(cacheDir, current);
  mkdirSync(file(next));
  await expect(saveCatalogue(cacheDir, next)).rejects.toThrow();
  expect(readdirSync(models)).toHaveLength(2);
  expect((await readCatalogue(cacheDir)).catalogue).toEqual(current);
});

test("competing updates cannot roll back a more recent catalogue", async () => {
  const { cacheDir, models } = fixture();
  const now = Date.now();
  const latest = catalogue(now);
  const writes = [latest, ...Array.from({ length: 8 }, (_, index) => catalogue(now - index - 1))];
  const results = await Promise.allSettled(writes.map((entry) => saveCatalogue(cacheDir, entry)));
  expect(results[0]?.status).toBe("fulfilled");
  expect(await readCatalogue(cacheDir)).toEqual({ source: "cache", catalogue: latest });
  expect(readdirSync(models).length).toBeLessThanOrEqual(2);
});

test("killing a process mid-download leaves the previous catalogue available offline", async () => {
  const { cacheDir } = fixture();
  const current = catalogue(Date.now());
  await saveCatalogue(cacheDir, current);
  const incoming = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      incoming.resolve();
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"object":"list","data":['));
          },
        }),
      );
    },
  });
  const script = `
    import { requestCatalogue } from "./src/catalogue/vercel.ts";
    import { saveCatalogue } from "./src/catalogue/cache.ts";
    const fresh = await requestCatalogue(${JSON.stringify(server.url.href)},AbortSignal.timeout(3000));
    await saveCatalogue(${JSON.stringify(cacheDir)},fresh);
  `;
  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd: join(import.meta.dir, ".."),
    timeout: 4000,
  });
  try {
    const started = await Promise.race([
      incoming.promise.then(() => true),
      child.exited.then(() => false),
    ]);
    expect(started).toBe(true);
    child.kill("SIGKILL");
    await child.exited;
    expect(await readCatalogue(cacheDir)).toEqual({ source: "cache", catalogue: current });
  } finally {
    if (child.exitCode === null) child.kill();
    await server.stop(true);
  }
});
