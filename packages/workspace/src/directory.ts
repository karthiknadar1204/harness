import { CString, dlopen, read } from "bun:ffi";
import { closeSync, opendirSync } from "node:fs";

type Entry = { name: string; directory: boolean };

function directoryLibrary() {
  const libc = "/usr/lib/libSystem.B.dylib";
  const shared = {
    dup: { args: ["i32"], returns: "i32" },
    closedir: { args: ["ptr"], returns: "i32" },
  } as const;
  const open = { args: ["i32"], returns: "ptr" } as const;
  const next = { args: ["ptr"], returns: "ptr" } as const;
  if (process.arch === "x64") {
    const { symbols } = dlopen(libc, { ...shared, fdopendir$INODE64: open, readdir$INODE64: next });
    return { ...symbols, fdopendir: symbols.fdopendir$INODE64, readdir: symbols.readdir$INODE64 };
  }
  return dlopen(libc, { ...shared, fdopendir: open, readdir: next }).symbols;
}

let library: ReturnType<typeof directoryLibrary> | undefined;

function* darwinEntries(fd: number): Generator<Entry> {
  library ??= directoryLibrary();
  const symbols = library;
  const duplicate = symbols.dup(fd);
  if (duplicate < 0) throw new Error("Unable to duplicate directory handle.");
  const dir = symbols.fdopendir(duplicate);
  if (!dir) {
    closeSync(duplicate);
    throw new Error("Unable to list directory.");
  }
  try {
    const dirent64 = { type: 20, name: 21 };
    while (true) {
      const item = symbols.readdir(dir);
      if (!item) break;
      const type = read.u8(item, dirent64.type);
      if (type !== 4 && type !== 8) continue;
      const name = new CString(item, dirent64.name).toString();
      if (name !== "." && name !== "..") yield { name, directory: type === 4 };
    }
  } finally {
    symbols.closedir(dir);
  }
}

export function* directoryEntries(fd: number): Generator<Entry> {
  if (process.platform === "darwin") return yield* darwinEntries(fd);
  if (process.platform !== "linux") throw new Error("Directory access is unavailable.");
  const folder = opendirSync(`/proc/self/fd/${fd}`);
  try {
    for (let item = folder.readSync(); item; item = folder.readSync()) {
      if (item.isDirectory() || item.isFile())
        yield { name: item.name, directory: item.isDirectory() };
    }
  } finally {
    folder.closeSync();
  }
}
