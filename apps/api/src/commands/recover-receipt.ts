import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { connectDatabase } from "@repo/account-db";
import { getReceiptTarget } from "@repo/account-db/usage";
import { z } from "zod";
import { gatewaySession, managedGateway } from "../services/gateway.ts";
import { reconcileReceipt } from "../services/receipt.ts";

async function recover(id: string, connection: string, key: string) {
  const db = connectDatabase(connection);
  try {
    const target = await getReceiptTarget(db, id);
    if (!target) return "not-found";
    if (target.status === "running" || target.status === "claimed") return "active";
    if (target.chargedUsd !== null) return "already-settled";
    if (target.generationId) return "use harness usage";
    const { HOME, PATH, VERCEL_TOKEN, VERCEL_ORG_ID } = process.env;
    const { stdout } = await promisify(execFile)(
      "vercel",
      [
        "ai-gateway",
        "requests",
        "list",
        "--session",
        gatewaySession(target),
        "--since",
        new Date(target.createdAt - 60_000).toISOString(),
        "--json",
      ],
      { env: { HOME, PATH, VERCEL_TOKEN, VERCEL_ORG_ID }, timeout: 30_000 },
    );
    return await reconcileReceipt(db, managedGateway(key), target, JSON.parse(stdout));
  } finally {
    await db.$client.end();
  }
}

const parsed = z.tuple([z.uuid()]).safeParse(process.argv.slice(2));
const { DATABASE_URL, AI_GATEWAY_API_KEY } = process.env;
if (!parsed.success || !DATABASE_URL || !AI_GATEWAY_API_KEY) {
  console.error("Provide an operation UUID and configure DATABASE_URL and AI_GATEWAY_API_KEY.");
  process.exitCode = 1;
} else {
  try {
    const outcome = await recover(parsed.data[0], DATABASE_URL, AI_GATEWAY_API_KEY);
    console.log(`Receipt recovery: ${outcome}.`);
    if (!["settled", "duplicate", "already-settled"].includes(outcome)) process.exitCode = 1;
  } catch {
    console.error(
      "Recovery failed. Check the database, Gateway access and signed-in Vercel CLI with ai-gateway requests support.",
    );
    process.exitCode = 1;
  }
}
