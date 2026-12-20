import { terminalFixture as terminal } from "../../../apps/cli/test/terminal/pty.ts";
import { discoverWorkspace, registerWorkspace } from "../../../packages/workspace/src/index.ts";

export { executable as binary } from "../../../apps/cli/test/terminal/fixture.ts";
export { terminal };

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
