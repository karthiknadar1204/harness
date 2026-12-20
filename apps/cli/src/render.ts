import { basename } from "node:path";
import { type AgentMode, historyHelp } from "@repo/agent";
import type { GitStatus, Workspace } from "@repo/workspace";
import { version } from "../package.json";

export const versionText = `harness ${version}\n`;

export const helpText = `Usage: harness [options]
       harness <command>

Confirm your project to open the interactive terminal.
Use /help, /status, /model, /mode, /usage, /new or /exit.
Enter submits, Ctrl+J adds a line, ↑ recalls history and Ctrl+C cancels.
Ctrl+D exits an empty prompt. Inputs and results are saved locally.

  harness resume [id]          Reopen project history with optional --account and provider flags
${historyHelp}

Interactive tools use paths relative to the confirmed project root.
  /read <path>                 Read a text file up to 64 KiB in any mode
  /create <path> <text>        Create a new file in Code mode after review
  /edit <path> "old" "new"     Replace one exact match using JSON strings
  /patch <array>               Review up to 8 edits, e.g. [{"path":"a.ts","before":"x","after":"y"}]
  /apply <request-id>          Review a saved Code proposal
  /diff [turn-id]              Inspect the latest or selected edit
  /logs [id] [page]            Inspect a command and its redacted output
  /report [turn-id]            Read a saved verification result
  /verify [turn-id] [test]     Compare original and edited code using Bun tests
  /undo [turn-id] [path]       Reverse a turn or a selected file after review
  /resume [id]                 Review an interrupted edit or undo
  /resume --keep               Keep current files and skip unresolved changes
  /run bun --version           Check the isolated Bun runtime in Code mode
  /run bun ./app.ts            Run a script using only the files listed
  /run bun test ./a.test.ts    Append dependency paths to include them

Tools require an interactive terminal. Each write and process needs approval.
Scripts, hooks and MCP servers use local Docker with external networking disabled.
Publishing uses Git and GitHub with separate approval for each change.
  /diff staged                 Inspect staged files
  /commit <message>            Commit staged changes only
  /push                        Publish the current branch to origin
  /pr <base> <title>           Open a GitHub pull request
  /publish status [id]         Check the last or selected publication
  /actions [id]                Inspect reviewed actions
  /skills [name fragment]      Find project skills
  /skill <name> [question]     Inspect or use one skill with --context
  /tools [server] [query]      List approved servers or search tools
  /tool <server>/<name> [JSON] Inspect the schema or invoke with arguments
  /hooks [enable|disable name] Review project hook permissions
  /hook <name> [action-id]     Run a hook or replay a recorded decision
  /delegate <path> <question> [ | <path> <question>]
                               Investigate one or two files with --context
The private local journal stores approved file contents for recovery and undo.
Context runs save filtered excerpts, inspections and model calls in the local journal.
  /compact                     Summarize older exchanges locally without a model call
                               Keep the newest two in full. Originals remain in /history.
  /context [step]              Inspect the local summary or a recorded model request
  /learning [on|pause|run]     Opt into local reviews of verified fixes
  /learning review <id>@<revision> via local|direct|managed
                               Send evidence once to the selected provider for advice
  /memory review [id]          Review evidence before approving a lesson
  /memory why                  Explain recall in the latest context request
  /memory test <id>            Propose a regression test with Code and --context
  /memory on|off               Control recall independently from learning

  doctor [--json]        Check local capabilities without opening a project or signing in
  login                  Sign in through a browser
  whoami                 Check the current CLI account
  logout                 Revoke the current CLI session
  models                 List public language models offline
  usage                  Show managed account usage for the last 30 days in UTC
  exec <prompt | ->      Run one command or read a prompt from a pipe
  queue                  Save an Ask prompt locally without calling a model

Model calls for the terminal and exec (disabled by default)
  --context              Share filtered project excerpts and relevant history with this provider
                         Up to 6 calls, 16 read-only tools, 120 seconds and $0.10 estimated
                         Use /context to inspect sources and /approve-plan <request-id> to retain a plan
                         Code proposes edits and offers verification after approval.
                         Up to two repairs share the original model limits and require consent.
  --provider managed     Use the signed-in account and Gateway (openai/gpt-5-mini)
  --model <id>           Pin the model. With no provider this enables managed calls
  --provider direct      Use --model openai/<id> and a personal OpenAI key
  --provider local       Use --model local/<id> with --base-url http://127.0.0.1:<port>/v1
  --context-window <n>   Set the local model's total token window, including output
  provider set direct    Read a personal OpenAI key from stdin into the profile keychain
  provider clear direct  Remove the saved key. HARNESS_OPENAI_KEY overrides the keychain

Model calls can incur charges. Use /usage for conversation totals and recent request IDs.

Account usage options
  --from YYYY-MM-DD      First day in UTC (inclusive)
  --to YYYY-MM-DD        Last day in UTC (inclusive, up to 366 days per report)
  --model <id>           Filter by exact model ID
  --purpose <name>       coding, plan, summary, learning or delegation
  --json                 Print the account report as JSON

Model catalogue options
  --account              Check model access for the signed-in account
  --json                 Print model metadata and prices as JSON
  --refresh              Fetch the latest public catalogue from Vercel AI Gateway

Account model preferences
  models get --account                         Show the current model and revision
  models set <id> --account [--request-id <key>]  Save a default for queue --account
  --json                 Print the setting or receipt as JSON

Retry a save within seven days with the same account, model ID and request ID.
A retry shows the original revision and the current setting.

Exec options
  --trust-root <path>    Required exact canonical project root, even with --cwd
  --account              Use the verified account and its model preferences
  --request-id <key>     Replay the original result for identical input within seven days
  --json                 Write version 1 JSON Lines on stdout

Use exec - to read standard input. Pass a single quoted prompt or slash command otherwise.
Exec returns 0 for success, 1 for an error, 2 for invalid input, 3 for unavailable inference.
Interrupts return 130 or 143. A closed connection returns 129 or 141.

Queue options
  --model <id>           Select a model by its exact ID from harness models
  --request-id <key>     Reuse a request key when retrying the same input
  --conversation <uuid>  Submit to an existing conversation
  --account              Scope the local entry to the verified account
  --trust-root <path>    Require this exact canonical project root for piped input

Read the queue prompt from standard input. Scripts receive a JSON receipt.

Options
  --account              Open the terminal with your verified account
  -c, --cwd <directory>  Start in a particular directory
  -h, --help             Show this help
  -v, --version          Show the installed version
`;

export function printable(value: string) {
  return value.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`,
  );
}

export function diagnostic(error: unknown): string {
  return error instanceof Error ? printable(error.message) : "Unable to start Harness.";
}

export function confirmDirectory(root: string): boolean {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Open an interactive terminal to confirm the project directory.");
  }
  process.stdout.write(`${versionText}\nDirectory  ${printable(root)}\n`);
  const answer = prompt("Trust this directory for this run? [y/N]");
  return /^(y|yes)$/i.test(answer?.trim() ?? "");
}

type Project = {
  workspace: Workspace;
  git: GitStatus | null;
  profile: string;
  mode: AgentMode;
};

const modes = { ask: "Ask", plan: "Plan", code: "Code" } satisfies Record<AgentMode, string>;

function gitSummary(git: GitStatus | null): string[] {
  if (!git) return ["Git        No Git repository"];
  if (git.kind === "unknown") return ["Git        Status unknown"];
  return [
    `Branch     ${git.branch === null ? "Detached HEAD" : printable(git.branch)}`,
    `Changes    ${git.hasChanges ? "Uncommitted changes" : "Clean"}`,
  ];
}

export function renderProject({ workspace, git, profile, mode }: Project): string {
  return [
    "",
    `Project    ${printable(basename(workspace.root) || workspace.root)}`,
    `Root       ${printable(workspace.root)}`,
    `Directory  ${printable(workspace.cwd)}`,
    ...gitSummary(git),
    `Profile    ${profile}`,
    `Mode       ${modes[mode]}`,
    "",
  ].join("\n");
}
