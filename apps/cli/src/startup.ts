import { discoverWorkspace, getGitStatus, workspaceIdentity } from "@repo/workspace";
import type { ProviderChoice } from "./commands/provider.ts";
import { openController } from "./commands/registry.ts";
import { confirmDirectory, renderProject } from "./render.ts";
import { loadSettings } from "./settings.ts";

function identify(root: string) {
  try {
    return workspaceIdentity(root);
  } catch {
    return null;
  }
}

export async function start(
  cwd: string,
  managed: boolean,
  provider: ProviderChoice | undefined,
): Promise<number> {
  const settings = await loadSettings();
  const workspace = await discoverWorkspace(cwd);
  const identity = identify(workspace.root);
  if (!confirmDirectory(workspace.root)) {
    process.stderr.write("Directory not trusted. Exiting.\n");
    return 1;
  }

  if (identity !== identify(workspace.root))
    throw new Error("Workspace changed during confirmation. Start again.");
  const git = workspace.kind === "git" ? await getGitStatus(workspace) : null;
  using controller = await openController({ workspace, settings, managed, identity, provider });
  const state = controller.readState();
  const { profile, mode } = controller.status(state);
  const header = renderProject({ workspace, git, profile, mode });
  const { runTerminal } = await import("./terminal/app.ts");
  process.stdout.write(header);
  return await runTerminal(controller, state);
}
