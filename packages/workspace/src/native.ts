import { dlopen } from "bun:ffi";

function fileOperations() {
  const shared = {
    flock: { args: ["i32", "i32"], returns: "i32" },
    unlinkat: { args: ["i32", "ptr", "i32"], returns: "i32" },
  } as const;
  const rename = { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" } as const;
  if (process.platform === "darwin") {
    const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", { ...shared, renameatx_np: rename });
    return { ...symbols, rename: symbols.renameatx_np, exclusive: 4 };
  }
  if (process.platform === "linux") {
    const { symbols } = dlopen("libc.so.6", { ...shared, renameat2: rename });
    return { ...symbols, rename: symbols.renameat2, exclusive: 1 };
  }
  throw new Error("Safe filesystem updates are unavailable.");
}

let library: ReturnType<typeof fileOperations> | undefined;

export function lockDirectory(fd: number) {
  library ??= fileOperations();
  const exclusive = 2;
  const nonblocking = 4;
  if (library.flock(fd, exclusive | nonblocking) !== 0)
    throw new Error("Workspace is busy or cannot be locked.");
}

export function renameAt(
  fd: number,
  from: string,
  to: string,
  operation: "exchange" | "exclusive",
) {
  library ??= fileOperations();
  const flag = operation === "exchange" ? 2 : library.exclusive;
  if (library.rename(fd, Buffer.from(`${from}\0`), fd, Buffer.from(`${to}\0`), flag) !== 0)
    throw new Error("Atomic workspace update failed.");
}

export function removeAt(fd: number, name: string) {
  library ??= fileOperations();
  if (library.unlinkat(fd, Buffer.from(`${name}\0`), 0) !== 0)
    throw new Error("Unable to remove temporary workspace file.");
}
