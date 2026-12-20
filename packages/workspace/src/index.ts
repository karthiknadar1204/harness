export { lockWorkspace, replaceWorkspaceFile } from "./apply.ts";
export { discoverWorkspace } from "./discover.ts";
export {
  checkoutVersion,
  getChangedPaths,
  getGitStatus,
  gitCommand,
  linkedWorktrees,
  ProjectChanged,
  projectVersion,
  safeStatusConfig,
  verifiedProject,
} from "./git.ts";
export { outsideWorkspace, registerWorkspace, worktreeIdentity } from "./identity.ts";
export { instructionPaths } from "./instructions.ts";
export {
  createWorkspaceFile,
  inspectNewFile,
  listWorkspaceDirectory,
  readWorkspaceFile,
  workspaceIdentity,
} from "./paths.ts";
export { workspaceSnapshot } from "./snapshot.ts";
export type { GitStatus, Workspace } from "./types.ts";
