export type Workspace = {
  cwd: string;
  root: string;
  kind: "git" | "directory";
};

export type GitStatus =
  | { kind: "known"; branch: string | null; head: string | null; hasChanges: boolean }
  | { kind: "unknown" };
