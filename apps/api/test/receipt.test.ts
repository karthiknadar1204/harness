import { expect, test } from "bun:test";
import { gatewaySession, managedModel, managedProvider } from "../src/services/gateway.ts";
import { selectReceipt } from "../src/services/receipt.ts";

const operation = { id: crypto.randomUUID(), attempt: 1 };
const session = gatewaySession(operation);
const entry = {
  generationId: "gen_example",
  clientSessionId: session,
  clientSessionIdSource: "explicit",
  aiModel: managedModel,
  aiProvider: managedProvider,
  httpStatus: 200,
  billedCost: 0.000532,
  inputTokens: 1520,
  outputTokens: 76,
};
const log = { requests: [entry], pagination: { next: null } };

test("provider correlation is opaque, stable per attempt and independent of account secrets", () => {
  const lease = { ...operation, userId: crypto.randomUUID(), token: crypto.randomUUID() };
  expect(gatewaySession(lease)).toBe(session);
  expect(session).not.toContain(operation.id);
  expect(gatewaySession({ ...operation, attempt: 2 })).not.toBe(session);
  expect(gatewaySession({ ...operation, id: crypto.randomUUID() })).not.toBe(session);
});

test("one matching receipt can follow a rejected, unbilled rate-limit retry", () => {
  const rejection = {
    ...entry,
    httpStatus: 429,
    billedCost: 0,
    inputTokens: 0,
    outputTokens: 0,
    generationId: "gen_limit",
  };
  expect(selectReceipt({ ...log, requests: [rejection, entry] }, session)?.generationId).toBe(
    entry.generationId,
  );
  expect(selectReceipt({ ...log, requests: [rejection] }, session)).toBeNull();
  expect(
    selectReceipt({ ...log, requests: [{ ...rejection, billedCost: 1 }, entry] }, session),
  ).toBeNull();
});

test("missing, unrelated, ambiguous and incomplete provider logs cannot settle usage", () => {
  for (const sample of [
    null,
    { requests: [] },
    { ...log, pagination: { next: "more" } },
    { ...log, requests: [entry, { ...entry, generationId: "gen_second" }] },
    ...[
      { clientSessionIdSource: "fingerprint" },
      { clientSessionId: "other" },
      { aiProvider: "other" },
      { aiModel: "openai/other" },
      { httpStatus: 500 },
      { generationId: "../other" },
      { billedCost: null },
    ].map((change) => ({ ...log, requests: [{ ...entry, ...change }] })),
  ]) {
    expect(selectReceipt(sample, session)).toBeNull();
  }
});
