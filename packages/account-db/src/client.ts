import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema/index.ts";

export function connectDatabase(connectionString: string) {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  pool.on("error", () => process.stderr.write("Account database connection lost.\n"));
  return drizzle(pool, { schema });
}

export type AccountDatabase = ReturnType<typeof connectDatabase>;
