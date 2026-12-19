import { join } from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { AccountDatabase } from "./client.ts";

export async function migrateAccounts(db: AccountDatabase) {
  await migrate(db, { migrationsFolder: join(import.meta.dir, "../migrations") });
}
