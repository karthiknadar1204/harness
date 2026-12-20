import { expect, test } from "bun:test";
import { join } from "node:path";
import { fingerprint } from "../../../packages/contracts/src/fingerprint.ts";
import { bundledCatalogue, saveCatalogue } from "../../../packages/models/src/catalogue/cache.ts";
import { openJournal } from "../../../packages/session/src/index.ts";
import { binary, journal, terminal } from "../recovery/project.ts";

test("a retired model replays its existing receipt but cannot claim a new queued task", async () => {
  using t = terminal();
  const id = "openai/gpt-5-mini";
  const queue = (key: string) =>
    Bun.spawnSync([binary, "queue", "--trust-root", t.repo, "--model", id, "--request-id", key], {
      cwd: t.repo,
      env: { PATH: process.env.PATH, HOME: t.home },
      stdin: Buffer.from("Explain the cart subtotal"),
      timeout: 6000,
    });
  const first = queue("original");
  expect(first.exitCode).toBe(0);
  const receipt = JSON.parse(first.stdout.toString());
  const catalogue = bundledCatalogue();
  expect(receipt.model).toMatchObject({ id, catalogueRevision: catalogue.revision });
  const fetchedAt = Date.now();
  const models = catalogue.models.map((model) =>
    model.id === id ? { ...model, deprecatedAt: fetchedAt } : model,
  );
  await saveCatalogue(join(t.home, ".cache", "harness"), {
    ...catalogue,
    fetchedAt,
    models,
    revision: fingerprint(models),
  });
  const second = queue("new");
  expect(second.exitCode).toBe(1);
  expect(second.stderr.toString()).toContain("Model unavailable");
  expect(second.stdout.byteLength).toBe(0);
  const retry = queue("original");
  expect(retry.exitCode).toBe(0);
  expect(JSON.parse(retry.stdout.toString())).toEqual({ ...receipt, replayed: true });
  using db = await openJournal(await journal(t));
  expect(db.query("SELECT id, request_key FROM operations WHERE kind='turn'").all()).toEqual([
    { id: receipt.operationId, request_key: "original" },
  ]);
}, 25000);
