import type { CommandState } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";

type ReviewContext = {
  root: string;
  cwd: string;
  network: false;
};

export type ApprovalReview = ReviewContext &
  (
    | { tool: "create"; path: string; text: string }
    | {
        tool: "run";
        command: string;
        args: string[];
        files: { path: string; version: string }[];
        image: string;
        timeoutMs: number;
        maxOutputBytes: number;
      }
  );

type Action = {
  id: string;
  state: CommandState;
  workspace: string;
  review: ApprovalReview;
  versions: string[];
};

export function approvalDigest(action: Action) {
  return fingerprint(action);
}
