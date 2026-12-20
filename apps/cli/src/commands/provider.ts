import type { ModelId } from "@repo/contracts/models";
import { directProvider, localProvider, type ModelProvider } from "@repo/models/provider";
import { readPrompt } from "./input.ts";

export type ProviderChoice =
  | { kind: "local"; modelId: ModelId; baseUrl: string; contextWindow: number | null }
  | { kind: "managed" | "direct"; modelId: ModelId | null };

export type ProviderAction = "set" | "clear";

function credential(profile: string) {
  return { service: "harness-cli:provider:openai", name: profile };
}

export async function providerCommand(action: ProviderAction, profile: string): Promise<string> {
  const key = credential(profile);
  if (action === "clear") {
    await Bun.secrets.delete(key).catch(() => {
      throw new Error("Could not remove the direct provider key from the OS credential store.");
    });
    return process.env.HARNESS_OPENAI_KEY === undefined
      ? "Cleared the stored direct provider key."
      : "Cleared the stored direct provider key. HARNESS_OPENAI_KEY is still set.";
  }

  if (process.stdin.isTTY) throw new Error("Pipe the direct provider key through standard input.");
  const value = await readPrompt(Bun.stdin.stream()).catch(() => {
    throw new Error("Could not read the direct provider key from standard input.");
  });
  directProvider(value);
  await Bun.secrets.set({ ...key, value }).catch(() => {
    throw new Error("Could not save the direct provider key in the OS credential store.");
  });
  return process.env.HARNESS_OPENAI_KEY === undefined
    ? "Saved the direct provider key."
    : "Saved the direct provider key. HARNESS_OPENAI_KEY takes precedence.";
}

export async function resolveProvider(
  choice: ProviderChoice | undefined,
  profile: string,
  managed: ModelProvider | null,
): Promise<ModelProvider | null> {
  if (!choice) return null;
  if (choice.kind === "managed") {
    if (managed?.kind !== "managed") throw new Error("Managed inference requires harness login.");
    return managed;
  }
  if (choice.kind === "local") return localProvider(choice.baseUrl);
  const key =
    process.env.HARNESS_OPENAI_KEY ??
    (await Bun.secrets.get(credential(profile)).catch(() => {
      throw new Error("Unlock the OS credential store or set HARNESS_OPENAI_KEY.");
    }));
  if (key === null) throw new Error("Run harness provider set direct or set HARNESS_OPENAI_KEY.");
  return directProvider(key);
}
