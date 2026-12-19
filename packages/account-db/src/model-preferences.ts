import type { ModelId } from "@repo/contracts/models";
import type { Preference } from "@repo/contracts/preferences";
import { eq, sql } from "drizzle-orm";
import type { AccountDatabase } from "./client.ts";
import type { Transaction } from "./operations.ts";
import { modelPreferences } from "./schema/model-preferences.ts";

export async function currentPreference(
  db: AccountDatabase,
  userId: string,
): Promise<Preference | null> {
  const [preference] = await db
    .select({
      modelId: modelPreferences.modelId,
      revision: modelPreferences.revision,
    })
    .from(modelPreferences)
    .where(eq(modelPreferences.userId, userId));
  return preference ?? null;
}

export async function savePreference(
  tx: Transaction,
  { userId, modelId }: { userId: string; modelId: ModelId },
) {
  const [saved] = await tx
    .insert(modelPreferences)
    .values({ userId, modelId, revision: 1 })
    .onConflictDoUpdate({
      target: modelPreferences.userId,
      set: {
        modelId,
        revision: sql`${modelPreferences.revision} + 1`,
        updatedAt: sql`clock_timestamp()`,
      },
    })
    .returning({ revision: modelPreferences.revision });
  if (!saved) throw new Error("Missing preference revision.");
  return String(saved.revision);
}
