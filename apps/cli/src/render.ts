import { version } from "../package.json";

export const versionText = `harness ${version}\n`;

export const helpText = `Usage: harness [options]

Show the current project and Git status after confirming the directory.

  -c, --cwd <directory>  Start in a particular directory
  -h, --help             Show this help
  -v, --version          Show the installed version
`;

export function diagnostic(error: unknown): string {
  return error instanceof Error ? error.message : "Unable to start Harness.";
}
