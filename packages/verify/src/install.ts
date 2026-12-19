import { createHash } from "node:crypto";
import { isBuiltin } from "node:module";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Parser } from "tar";
import { z } from "zod";
import { CopyError, type Source } from "./candidate.ts";

const maxDownload = 128 * 1024;
const maxDecoded = 512 * 1024;
const maxFile = 64 * 1024;
const maxFiles = 16;

export const packageSchema = z.strictObject({
  name: z
    .string()
    .max(214)
    .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/)
    .refine(
      (name) => !name.split("/").some((part) => part.endsWith(".") || part === "node_modules"),
    ),
  version: z.string().regex(/^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/),
  integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/),
});

type Package = z.infer<typeof packageSchema>;

const pins = z
  .array(packageSchema)
  .max(4)
  .refine((list) => new Set(list.map(({ name }) => name)).size === list.length);
const empty = z.strictObject({}).optional();
const manifest = z.object({
  name: z.string(),
  version: z.string(),
  type: z.enum(["module", "commonjs"]).optional(),
  main: z.string().optional(),
  scripts: z.record(z.string(), z.string()).optional(),
  dependencies: empty,
  peerDependencies: empty,
  optionalDependencies: empty,
  bundledDependencies: z.never().optional(),
  bundleDependencies: z.never().optional(),
  bin: z.never().optional(),
  exports: z.never().optional(),
  module: z.never().optional(),
});

function rejected(): never {
  throw new CopyError(
    "Unsupported npm archive. Only small JavaScript packages without runtime dependencies or install hooks are supported.",
  );
}

function checkManifest(pin: Package, files: Map<string, string>) {
  const value = manifest.parse(JSON.parse(files.get("package.json") ?? ""));
  const { name, version, type, main, scripts } = value;
  if (name !== pin.name || version !== pin.version) rejected();
  if (
    scripts &&
    Object.keys(scripts).some((name) =>
      /^(?:pre|post)?(?:install|prepare|publish|pack)$/i.test(name),
    )
  )
    rejected();
  const entry = (main ?? "index.js").replace(/^\.\//, "");
  if (!/\.[cm]?js$/.test(entry) || !files.has(entry)) rejected();
  files.set("package.json", JSON.stringify({ name, version, type, main }));
}

function checkImports(files: Map<string, string>) {
  const parser = new Bun.Transpiler({ loader: "js" });
  for (const [path, text] of files) {
    if (path.endsWith(".json")) {
      JSON.parse(text);
      continue;
    }
    for (const imported of parser.scanImports(text)) {
      const specifier = imported.path;
      if (isBuiltin(specifier)) continue;
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) rejected();
      const target = join(dirname(path), specifier);
      if (
        ![target, `${target}.js`, `${target}.json`, join(target, "index.js")].some((path) =>
          files.has(path),
        )
      )
        rejected();
    }
  }
}

function parseFiles(data: Buffer) {
  if (data.subarray(0, 8).toString() !== "package/") rejected();
  const files = new Map<string, string>();
  const seen = new Set<string>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const archive = new Parser({
    strict: true,
    sync: true,
    maxMetaEntrySize: 1024,
    onReadEntry(entry) {
      if (entry.type !== "File" || entry.size > maxFile || entry.linkpath) rejected();
      const parts = entry.path.split("/");
      if (
        parts.shift() !== "package" ||
        parts.length > 6 ||
        parts.some(
          (part) =>
            !/^[a-zA-Z0-9_][\w.-]{0,99}$/.test(part) ||
            part.endsWith(".") ||
            part.toLowerCase() === "node_modules",
        )
      )
        rejected();
      const path = parts.join("/");
      if (seen.has(path.toLowerCase()) || seen.size >= 32) rejected();
      seen.add(path.toLowerCase());
      if (/^(?:license|readme|changelog|notice)(?:\.md|\.txt)?$/i.test(path)) {
        entry.resume();
        return;
      }
      if (
        !/\.(?:[cm]?js|json)$/.test(path) ||
        path.endsWith("/package.json") ||
        files.size >= maxFiles
      )
        rejected();
      const chunks: Buffer[] = [];
      entry.on("data", (chunk: Buffer) => chunks.push(chunk));
      entry.on("end", () => {
        const content = Buffer.concat(chunks);
        if (content.length !== entry.size || content.includes(0)) rejected();
        files.set(path, decoder.decode(content));
      });
    },
  });
  let finished = false;
  archive.on("meta", rejected);
  archive.on("ignoredEntry", rejected);
  archive.on("error", rejected);
  archive.on("eof", () => {
    finished = true;
  });
  archive.end(data);
  if (!finished) rejected();
  return files;
}

export function verifiedFiles(input: Package, archive: Buffer): Source[] {
  const pin = packageSchema.parse(input);
  if (
    archive.length > maxDownload ||
    pin.integrity !== `sha512-${createHash("sha512").update(archive).digest("base64")}`
  )
    throw new CopyError("Downloaded npm package does not match the locked integrity.");
  try {
    const files = parseFiles(gunzipSync(archive, { maxOutputLength: maxDecoded }));
    checkManifest(pin, files);
    checkImports(files);
    return Array.from(files, ([path, text]) => ({
      path: `node_modules/${pin.name}/${path}`,
      text,
    }));
  } catch {
    rejected();
  }
}

async function download(pin: Package, signal: AbortSignal) {
  const { name, version } = pin;
  const filename = `${name.split("/").at(-1)}-${version}.tgz`;
  const url = `https://registry.npmjs.org/${name}/-/${filename}`;
  const response = await fetch(url, {
    headers: { "accept-encoding": "identity" },
    tls: { rejectUnauthorized: true },
    credentials: "omit",
    redirect: "error",
    decompress: false,
    verbose: false,
    signal,
  });
  if (
    !response.body ||
    response.status !== 200 ||
    Number(response.headers.get("content-length")) > maxDownload
  ) {
    await response.body?.cancel();
    throw new CopyError("The npm package is unavailable or exceeds the download limit.");
  }
  const data = Buffer.alloc(maxDownload);
  let offset = 0;
  for await (const chunk of response.body) {
    if (offset + chunk.byteLength > maxDownload)
      throw new CopyError("The npm package exceeds the download limit.");
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data.subarray(0, offset);
}

export async function install(
  packages: readonly Package[],
  signal: AbortSignal,
): Promise<Source[]> {
  const selected = pins.safeParse(packages);
  if (!selected.success)
    throw new CopyError(
      "Expected up to four unique public npm packages pinned with SHA-512 integrity.",
    );
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  const files: Source[] = [];
  for (const pin of selected.data) {
    deadline.throwIfAborted();
    const archive = await download(pin, deadline).catch(() => {
      throw new CopyError("Could not download a bounded archive from the npm registry.");
    });
    deadline.throwIfAborted();
    files.push(...verifiedFiles(pin, archive));
    if (files.length > maxFiles)
      throw new CopyError("Too many npm package files for verification.");
  }
  return files;
}
