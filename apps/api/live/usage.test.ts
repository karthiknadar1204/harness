import { expect, test } from "bun:test";
import { confirm } from "../e2e/device.ts";
import { withDevices } from "../e2e/fixture.ts";
import { createTerminal } from "../e2e/terminal.ts";
import { compareBrowser, usage } from "../e2e/usage.ts";
import { managedModel } from "../src/services/gateway.ts";
import { checkManagedCli } from "./managed-cli.ts";

const live = test.skipIf(process.env.HARNESS_LIVE_USAGE !== "1");

live(
  "each account sees only its own live Gateway receipt in the CLI and browser",
  async () => {
    const apiKey = process.env.AI_GATEWAY_API_KEY;
    if (!apiKey) throw new Error("A live Gateway key is required.");
    await withDevices({ apiKey, requestsPerMinute: 1 }, async (devices, cleanup) => {
      const { db, terminal, page, otherPage, login, other } = devices;
      const second = await createTerminal(terminal.origin);
      cleanup.unshift(second.close);
      const owners = [
        { cli: terminal, browser: page, account: login },
        { cli: second, browser: otherPage, account: other },
      ];
      for (const { cli, browser } of owners) await confirm(browser, cli, "Approve");
      const calls = await Promise.all(
        owners.map(async ({ cli, browser, account }) => ({
          cli,
          browser,
          userId: account.user.id,
          receipt: await checkManagedCli(cli, [apiKey, login.token, other.token]),
        })),
      );
      for (const { cli, browser, userId, receipt } of calls) {
        const report = await usage(cli, []);
        expect(report.totals).toMatchObject({
          calls: 1,
          settled: 1,
          pending: 0,
          reconciled: 0,
          inputTokens: receipt.inputTokens,
          outputTokens: receipt.outputTokens,
        });
        expect(report.recent).toHaveLength(1);
        expect(report.recent[0]).toMatchObject({
          callId: receipt.key,
          modelId: managedModel,
          status: "succeeded",
        });
        const result = await db.$client.query(
          `SELECT c.charge_id, trim_scale(c.amount_usd)::text AS amount, c.amount_usd = $2::numeric AS matches
         FROM generation_charges c JOIN operations o ON o.id=c.operation_id WHERE o.user_id=$1`,
          [userId, receipt.cost],
        );
        expect(result.rows).toEqual([
          { charge_id: receipt.generationId, amount: report.totals.costUsd, matches: true },
        ]);
        const text = await cli.capture(
          ["usage", "--model", managedModel, "--purpose", "coding"],
          cli.origin,
          null,
        );
        expect(text.exit).toBe(0);
        expect(text.stdout).toContain(receipt.key);
        expect(text.stdout).toContain(`$${report.totals.costUsd} USD`);
        await compareBrowser(browser, report, () => browser.goto("/account/usage"));
      }
    });
  },
  180_000,
);
