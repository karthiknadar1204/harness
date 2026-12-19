import { connectDatabase } from "@repo/account-db";

export async function createTestDatabase() {
  const connection = process.env.TEST_DATABASE_URL;
  if (!connection) throw new Error("TEST_DATABASE_URL is required to create an isolated database.");
  const admin = connectDatabase(connection);
  const name = `harness_test_${crypto.randomUUID().replaceAll("-", "")}`;
  try {
    await admin.$client.query(`CREATE DATABASE "${name}"`);
  } catch (error) {
    await admin.$client.end();
    throw error;
  }
  const url = new URL(connection);
  url.pathname = `/${name}`;
  const db = connectDatabase(url.href);
  return {
    db,
    async close() {
      try {
        await db.$client.end();
        await admin.$client.query(`DROP DATABASE "${name}"`);
      } finally {
        await admin.$client.end();
      }
    },
  };
}
