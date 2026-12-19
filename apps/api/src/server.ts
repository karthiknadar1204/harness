import { createApp } from "./app.ts";
import { auth, db, env } from "./auth.ts";
import { listen } from "./listen.ts";

const server = listen(
  createApp({
    auth,
    db,
    models: {
      catalogue: "gateway",
      accounts: new Map(),
      allowedModels: env.HARNESS_ALLOWED_MODELS ?? null,
    },
  }),
  env.PORT,
);

async function shutdown() {
  await server.stop();
  await db.$client.end();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
