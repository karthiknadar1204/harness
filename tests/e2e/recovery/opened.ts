import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export function opened(pid: number, path: string) {
  if (process.platform === "darwin")
    return Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-t", "-a", "-p", String(pid), path], {
      timeout: 2000,
    }).success;
  const files = `/proc/${pid}/fd`;
  const journal = statSync(path);
  return readdirSync(files).some((fd) => {
    const info = statSync(join(files, fd), { throwIfNoEntry: false });
    return info?.dev === journal.dev && info.ino === journal.ino;
  });
}
