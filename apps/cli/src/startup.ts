import { discoverWorkspace, getGitStatus } from "@repo/workspace";
import { openController } from "./commands/registry.ts";
import { confirmDirectory, renderProject } from "./render.ts";
import { loadSettings } from "./settings.ts";

export async function start(cwd: string, managed: boolean): Promise<number> {
  const settings = await loadSettings();
  const workspace = await discoverWorkspace(cwd);
  if (!confirmDirectory(workspace.root)) {
    process.stderr.write("Directory not trusted. Exiting.\n");
    return 1;
  }

  const git = workspace.kind === "git" ? await getGitStatus(workspace) : null;
  using controller = await openController({ workspace, settings, managed });
  const state = controller.readState();
  const { profile, mode } = controller.status(state);
  const header = renderProject({ workspace, git, profile, mode });
  const { runTerminal } = await import("./terminal/app.ts");
  process.stdout.write(header);
  return await runTerminal(controller, state);
}
