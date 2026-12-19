import type { AgentMode } from "@repo/agent";
import { discoverWorkspace, getGitStatus, registerWorkspace } from "@repo/workspace";
import { confirmDirectory, renderProject } from "./render.ts";
import { loadSettings } from "./settings.ts";

export async function start(cwd: string): Promise<number> {
  const settings = await loadSettings();
  const workspace = await discoverWorkspace(cwd);
  if (!confirmDirectory(workspace.root)) {
    process.stderr.write("Directory not trusted. Exiting.\n");
    return 1;
  }

  const git = workspace.kind === "git" ? await getGitStatus(workspace) : null;
  const identity = await registerWorkspace({ workspace, ...settings });
  const mode: AgentMode = "ask";
  process.stdout.write(renderProject({ workspace, git, profile: identity.profile, mode }));
  return 0;
}
