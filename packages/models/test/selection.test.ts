import { expect, test } from "bun:test";
import { modelIdSchema } from "@repo/contracts/models";
import { normalizeCatalogue } from "../src/catalogue/normalize.ts";
import { checkDispatch, type ModelPolicy, resolveAvailability, selectModel } from "../src/index.ts";

const id = (name: string) => modelIdSchema.parse(`creator/${name}`);
const entry = {
  id: id("first"),
  type: "language",
  context_window: 64000,
  max_tokens: 16000,
  tags: ["tool-use"],
};
const catalogue = normalizeCatalogue(
  {
    object: "list",
    data: [
      entry,
      { ...entry, id: id("second"), context_window: 8000, max_tokens: 4000 },
      { ...entry, id: id("third") },
      { ...entry, id: id("fourth") },
    ],
  },
  100,
);
const defaults = {
  explicit: null,
  allowedModels: null,
  conversation: null,
  profile: null,
  connection: "managed",
  account: null,
  catalogue,
  now: 101,
} as const;
const policy: ModelPolicy = {
  adapter: "supported",
  allowedModels: null,
  access: "granted",
  spend: "within-limit",
  compatibility: "unknown",
};
const selection = selectModel(defaults);

test("explicit, conversation, profile and opted-in account choices precede the default", () => {
  const account = { enabled: true, modelId: id("fourth") };
  const profile = id("third");
  const conversation = id("second");
  const explicit = id("first");
  for (const [options, source, expected] of [
    [{ explicit, conversation, profile, account }, "explicit", explicit],
    [{ conversation, profile, account }, "conversation", conversation],
    [{ profile, account }, "profile", profile],
    [{ account }, "account", account.modelId],
    [{ account: { ...account, enabled: false } }, "default", explicit],
    [{ account, connection: "local" }, "default", explicit],
  ] as const) {
    const result = selectModel({ ...defaults, ...options });
    expect(result.source).toBe(source);
    expect(result.model.id).toBe(expected);
    expect(result.route.allowFallbacks).toBe(false);
  }
  expect(() => selectModel({ ...defaults, conversation: id("removed"), profile })).toThrow(
    "unavailable",
  );
});

test("selection recomputes budgets on model changes and retains exact catalogue metadata", () => {
  const changed = selectModel({ ...defaults, explicit: id("second") });
  expect(changed.budget).toEqual({ inputTokens: 6000, reservedOutputTokens: 2000 });
  expect(selection.budget).toEqual({ inputTokens: 55808, reservedOutputTokens: 8192 });
  expect(selection.catalogueRevision).toBe(catalogue.revision);
  expect(catalogue.models[0]).toEqual(selection.model);
  expect(selection.model).not.toBe(catalogue.models[0]);
  expect(selection.connection).toBe("managed");
});

test("code mode requires both tool support and independently verified compatibility", () => {
  const probe = { model: selection.model, mode: "code", policy, now: 110 } as const;
  expect(resolveAvailability(probe).status).toBe("unknown");
  const verified = { ...policy, compatibility: "verified" } as const;
  expect(resolveAvailability({ ...probe, policy: verified }).status).toBe("available");
  expect(
    resolveAvailability({ ...probe, policy: verified, model: { ...probe.model, tags: [] } }).status,
  ).toBe("unavailable");
  expect(
    resolveAvailability({ ...probe, policy: { ...policy, compatibility: "failed" } }).status,
  ).toBe("unavailable");
});

test("dispatch rechecks current limits, ownership policy, budget, adapter and allowed route", () => {
  const dispatch = {
    selection,
    connection: "managed",
    mode: "ask",
    policy,
    catalogue,
    now: 110,
  } as const;
  expect(checkDispatch(dispatch).status).toBe("available");
  for (const [changed, expected] of [
    [{ access: "denied" }, "restricted"],
    [{ spend: "exhausted" }, "restricted"],
    [{ allowedModels: [id("third")] }, "restricted"],
    [{ adapter: "unsupported" }, "unavailable"],
    [{ adapter: "unknown" }, "unknown"],
    [{ access: "unknown" }, "unknown"],
    [{ spend: "unknown" }, "unknown"],
  ] as const) {
    expect(checkDispatch({ ...dispatch, policy: { ...policy, ...changed } }).status).toBe(expected);
  }
  expect(checkDispatch({ ...dispatch, connection: "local" }).reason).toBe("connection_changed");
  for (const [change, reason] of [
    [{ id: id("other") }, "model_removed"],
    [{ context_window: 8192 }, "limits_changed"],
    [{ max_tokens: 1024 }, "limits_changed"],
    [{ deprecated_at: 105 }, "model_retired"],
    [{ max_tokens: 0 }, "unknown_limits"],
  ] as const) {
    const updated = normalizeCatalogue({ object: "list", data: [{ ...entry, ...change }] }, 101);
    expect(checkDispatch({ ...dispatch, catalogue: updated }).reason).toBe(reason);
  }
});
