export type ActionResult = {
  status: "completed" | "failed" | "uncertain";
  text: string;
};

export type ReviewedAction = {
  tool: "commit" | "push" | "pr" | "hook" | "mcp";
  network: boolean;
  lines: readonly string[];
  digest: string;
  recovery?: string;
  run: (id: string, signal: AbortSignal) => Promise<ActionResult>;
};
