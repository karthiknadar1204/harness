import { createApp } from "./app.ts";
import { auth, db, env } from "./auth.ts";
import { generationOptions } from "./env.ts";
import { listen } from "./listen.ts";

const server = listen(
  createApp({
    auth,
    db,
    generation: generationOptions(env),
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
  process.exit(0);
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
