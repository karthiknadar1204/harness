import { connectDatabase } from "./client.ts";
import { migrateAccounts } from "./migrations.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required.");
const db = connectDatabase(url);
try {
  await migrateAccounts(db);
} finally {
  await db.$client.end();
}
