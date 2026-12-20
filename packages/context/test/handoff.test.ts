import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceIdentity } from "@repo/workspace";
import { buildHandoff, ContextLimitError, parseInvestigations } from "../src/index.ts";

test("one or two investigations require explicit visible source paths and questions", () => {
  const requests = parseInvestigations(
    "/delegate ./price.ts:5-8 Where is tax? | fee.ts What are the fees?",
  );
  expect(requests).toEqual([
    { action: { tool: "read", path: "price.ts", start: 5, end: 8 }, question: "Where is tax?" },
    {
      action: { tool: "read", path: "fee.ts", start: 1, end: 100 },
      question: "What are the fees?",
    },
  ]);
  for (const invalid of [
    "/delegate",
    "/delegate ../other.ts tax",
    "/delegate .env secrets",
    "/delegate /file.ts price",
    "/delegate price.ts",
    "/delegate price.ts Explain |",
    "/delegate price.ts:9-3 why",
    "/delegate file.ts:0-10 tax",
    "/delegate a.ts:2-65537 tax",
    "/delegate a.ts tax | b.ts fee | c.ts total",
    "/delegate a.ts tax\n/run bun --version",
  ])
    expect(parseInvestigations(invalid)).toBeNull();
});

test("each request includes only the selected range and filtered question, with schema overhead charged", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-handoff-")));
  try {
    const workspace = { root, identity: workspaceIdentity(root), protectedRoots: [] };
    writeFileSync(join(root, "AGENTS.md"), "private guidance");
    writeFileSync(
      join(root, "tax.ts"),
      'unrequested header\nexport const taxRate=7;\nconst password = "do not send";\n',
    );
    writeFileSync(join(root, "fee.ts"), "export const deliveryFee=499;\n");
    symlinkSync(join(root, "tax.ts"), join(root, "alias.ts"));
    function investigation(command: string) {
      const request = parseInvestigations(command)?.[0];
      if (!request) throw new Error("Missing investigation.");
      return request;
    }
    const options = {
      workspace,
      window: 6144,
      outputTokens: 768,
      signal: AbortSignal.timeout(5000),
      managed: true,
      correction: false,
      investigation: investigation("/delegate tax.ts:2-3 api_key=personal | fee.ts deliveryFee"),
    };
    const saved = await buildHandoff(options);
    expect(saved.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(saved.messages[0]?.content).not.toContain("taxRate");
    expect(saved.messages[1]?.content).toContain("taxRate");
    expect(saved.messages[1]?.content).toContain("[REDACTED]");
    const sent = JSON.stringify(saved.messages);
    for (const term of [
      "personal",
      "do not send",
      "unrequested header",
      "private guidance",
      "deliveryFee",
      "fee.ts",
      root,
    ])
      expect(sent).not.toContain(term);
    expect(saved.budget.schema).toBeGreaterThan(0);
    expect(saved.budget.estimated).toBe(saved.manifest.reduce((n, item) => n + item.tokens, 0));
    expect(saved.file).toMatchObject({ path: "tax.ts", start: 2, end: 3 });
    const correction = await buildHandoff({ ...options, correction: true });
    expect(correction.messages[1]).toEqual(saved.messages[1]);
    expect(correction.messages[0]?.content).toContain("fully redacted");
    expect(correction.budget.estimated).toBeGreaterThan(saved.budget.estimated);
    expect(correction.messages[1]?.content).toContain(
      JSON.stringify({
        result: { references: [{ path: "tax.ts", start: 2, end: 3 }], answer: "" },
      }),
    );
    const local = await buildHandoff({ ...options, managed: false });
    expect(local.budget.schema).toBe(0);
    expect(local.budget.estimated).toBeLessThan(saved.budget.estimated);
    await expect(buildHandoff({ ...options, window: 1024 })).rejects.toBeInstanceOf(
      ContextLimitError,
    );
    await expect(
      buildHandoff({ ...options, investigation: investigation("/delegate alias.ts Why?") }),
    ).rejects.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
