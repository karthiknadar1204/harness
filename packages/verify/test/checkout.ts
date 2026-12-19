import { operationKeySchema } from "@repo/contracts/operations";
import { commitCommand, openJournal } from "@repo/session";
import { registerWorkspace, workspaceIdentity } from "@repo/workspace";

export async function codeSession(root: string, stateDir: string) {
  const profile = "verify";
  const { worktreeId } = await registerWorkspace({
    workspace: { root, cwd: root, kind: "git" },
    stateDir,
    profile,
  });
  const scope = { kind: "project", profile, worktreeId, account: null } as const;
  const options = { root, stateDir, scope };
  const db = await openJournal(options);
  const key = operationKeySchema.parse(crypto.randomUUID());
  const result = commitCommand(db, {
    key,
    input: "/mode code",
    execute: (state) => ({
      state: { ...state, mode: "code" },
      events: [
        { version: 1, sequence: 1, requestId: key, type: "started", command: "mode" },
        { version: 1, sequence: 2, requestId: key, type: "message", text: "Code" },
        {
          version: 1,
          sequence: 3,
          requestId: key,
          type: "finished",
          exitCode: 0,
          outcome: "success",
        },
      ],
    }),
  });
  if (result.kind !== "created") throw new Error("Could not enter Code mode.");
  const workspace = { root, identity: workspaceIdentity(root), protectedRoots: [stateDir] };
  return { db, state: result.state, workspace, signal: new AbortController().signal, options };
}
