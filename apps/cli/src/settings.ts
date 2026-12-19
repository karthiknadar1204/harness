import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { modelIdSchema } from "@repo/contracts/models";
import { z } from "zod";

const profileName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const settingsSchema = z.object({
  profile: profileName.optional(),
  profiles: z.record(profileName, z.object({ model: modelIdSchema.optional() })).optional(),
});

async function readSettings(path: string) {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON in ${path}.`);
  }
  const settings = settingsSchema.safeParse(data);
  if (!settings.success) throw new Error(`Invalid profile or model in ${path}.`);
  return settings.data;
}

export async function loadSettings() {
  const home = homedir();
  const { XDG_CONFIG_HOME: config, XDG_STATE_HOME: state } = process.env;
  const configHome = config && isAbsolute(config) ? config : join(home, ".config");
  const stateHome = state && isAbsolute(state) ? state : join(home, ".local", "state");
  const settings = await readSettings(join(configHome, "harness", "settings.json"));
  const profile = settings.profile ?? "default";
  return {
    profile,
    configDir: join(configHome, "harness"),
    profileModel: settings.profiles?.[profile]?.model ?? null,
    stateDir: join(stateHome, "harness"),
  };
}
