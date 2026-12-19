import { cacheDirectory, readCatalogue } from "@repo/models/catalogue";
import { verifiedSession } from "./auth/session.ts";

export async function modelSource(profile: string, managed: boolean) {
  if (!managed) {
    const { catalogue, source } = await readCatalogue(cacheDirectory());
    return {
      account: null,
      provider: null,
      access: { kind: "local" } as const,
      source,
      catalogue,
      allowedModels: null,
      preference: null,
    };
  }
  const session = await verifiedSession(profile);
  const [{ catalogue, source, availability }, preference] = await Promise.all([
    session.models(),
    session.getPreference(),
  ]);
  const allowedModels = new Set(
    catalogue.models
      .filter(({ id }) => {
        const status = availability.get(id)?.ask.status;
        return status === "available" || status === "unknown";
      })
      .map((model) => model.id),
  );
  return {
    account: session.account,
    provider: session.provider,
    catalogue,
    source,
    allowedModels,
    preference,
    access: {
      kind: "managed",
      email: session.email,
      preference: preference?.modelId ?? null,
      availability,
    } as const,
  };
}
