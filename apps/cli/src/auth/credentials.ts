import { z } from "zod";

export const sessionToken = z
  .string()
  .regex(/^[!-~]+$/)
  .brand<"SessionToken">();
export type SessionToken = z.infer<typeof sessionToken>;

export function credentials(origin: string, profile: string) {
  const key = { service: `harness-cli:${origin}`, name: profile };
  return {
    async read() {
      const stored = await Bun.secrets.get(key).catch(() => {
        throw new Error("Cannot access the OS credential store. Unlock it and try again.");
      });
      if (stored === null) return null;
      const parsed = sessionToken.safeParse(stored);
      if (!parsed.success)
        throw new Error("Invalid Harness credential in the OS credential store.");
      return parsed.data;
    },
    async save(token: SessionToken) {
      await Bun.secrets.set({ ...key, value: token }).catch(() => {
        throw new Error("Could not save the CLI session in the OS credential store.");
      });
    },
    async remove() {
      await Bun.secrets.delete(key).catch(() => {
        throw new Error("Could not remove the CLI session from the OS credential store.");
      });
    },
  };
}
