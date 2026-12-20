import { executable } from "../../../apps/cli/test/terminal/fixture.ts";
import { installedTerminal } from "../../../apps/cli/test/terminal/pty.ts";
import { discoverWorkspace, registerWorkspace } from "../../../packages/workspace/src/index.ts";

export const binary = process.env.HARNESS_E2E_CLI ?? executable;

export function terminal() {
  return installedTerminal(binary);
}

export async function journal(t: ReturnType<typeof terminal>) {
  const workspace = await discoverWorkspace(t.repo);
  const { root, profile, worktreeId } = await registerWorkspace({
    stateDir: t.state,
    profile: "default",
    workspace,
  });
  const scope = { kind: "project", profile, worktreeId, account: null } as const;
  return { stateDir: t.state, root, scope };
}
