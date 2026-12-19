import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

async function readProfile(path: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "default";
    throw error;
  }

  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON in ${path}.`);
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error(`Expected a settings object in ${path}.`);
  }
  if (!("profile" in settings)) return "default";
  if (typeof settings.profile !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(settings.profile)) {
    throw new Error(
      `Invalid profile in ${path}. Use 1–64 letters, digits, underscores or hyphens.`,
    );
  }
  return settings.profile;
}

export async function loadSettings() {
  const home = homedir();
  const { XDG_CONFIG_HOME: config, XDG_STATE_HOME: state } = process.env;
  const configHome = config && isAbsolute(config) ? config : join(home, ".config");
  const stateHome = state && isAbsolute(state) ? state : join(home, ".local", "state");
  return {
    profile: await readProfile(join(configHome, "harness", "settings.json")),
    stateDir: join(stateHome, "harness"),
  };
}
