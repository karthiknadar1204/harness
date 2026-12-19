import { filterSecrets } from "@repo/policy";
import { getGitStatus } from "@repo/workspace";
import { result } from "./evidence.ts";
import type { ToolWorkspace } from "./workspace.ts";

export async function gitStatus({ root }: ToolWorkspace) {
  const status = await getGitStatus({ root, cwd: root, kind: "git" });
  if (status.kind === "unknown") return result("Git status unavailable.", [], null);
  const branch =
    status.branch === null ? "detached" : filterSecrets(status.branch).slice(0, 256).toWellFormed();
  const head = status.head ?? "no commits";
  return result(
    `Branch ${branch}\nHEAD ${head}\nWorking tree ${status.hasChanges ? "modified" : "clean"}`,
    [],
    null,
  );
}
