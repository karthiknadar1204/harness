import { expect, test } from "bun:test";
import { commandEventsSchema, commandStateSchema } from "@repo/contracts/events";
import { modelIdSchema } from "@repo/contracts/models";
import { operationKeySchema } from "@repo/contracts/operations";
import { bundledCatalogue, normalizeCatalogue } from "@repo/models/catalogue";
import { type CommandContext, runCommand } from "../src/controller.ts";

const catalogue = bundledCatalogue();
const context: CommandContext = {
  project: "shop",
  root: "/tmp/shop",
  cwd: "/tmp/shop/src",
  profile: "personal",
  catalogue,
  source: "bundled",
  profileModel: null,
  access: { kind: "local" },
};
const state = commandStateSchema.parse({
  conversationId: crypto.randomUUID(),
  mode: "ask",
  modelId: null,
});
const requestId = operationKeySchema.parse("A");

test("switching models recalculates the usable window and output reserve", () => {
  const catalogue = normalizeCatalogue(
    {
      object: "list",
      data: [
        { id: "shop/wide", type: "language", context_window: 64000, max_tokens: 16000 },
        { id: "shop/small", type: "language", context_window: 4096, max_tokens: 512 },
      ],
    },
    100,
  );
  const wide = runCommand({
    context: { ...context, catalogue },
    state,
    requestId,
    input: "/model shop/wide",
  });
  expect(wide.events[1]).toMatchObject({
    type: "message",
    text: expect.stringContaining("20582 input"),
  });
  const small = runCommand({
    context: { ...context, catalogue },
    state: wide.state,
    requestId,
    input: "/model shop/small",
  });
  expect(small.events[1]).toMatchObject({
    type: "message",
    text: expect.stringContaining("3174 input including tools · 512 reserved output"),
  });
  expect(small.state.conversationId).toBe(wide.state.conversationId);
});
function run(input: string) {
  const step = runCommand({ context, state, input, requestId });
  commandEventsSchema.parse(step.events);
  return step;
}

test("the controller reports local state, updates the next choice and starts a clean conversation", () => {
  const status = run("/status");
  expect(status.events[1]).toMatchObject({
    type: "status",
    mode: "ask",
    connection: "local",
    model: { id: "openai/gpt-5-mini" },
  });
  const change = run("/model anthropic/claude-sonnet-4.6");
  expect(change.state.modelId).toBe(modelIdSchema.parse("anthropic/claude-sonnet-4.6"));
  const plan = runCommand({ context, state: change.state, requestId, input: "/mode plan" });
  expect(plan.state.mode).toBe("plan");
  const next = runCommand({ context, state: plan.state, requestId, input: "/new" });
  expect(next.state.conversationId).not.toBe(state.conversationId);
  expect(next.state.modelId).toBeNull();
  expect(next.state.mode).toBe("ask");
});

test("invalid commands, unavailable inference, and multiline content never change state", () => {
  for (const input of [
    "/unknown",
    "/mode write",
    "/status more",
    "/exit now",
    "/model unknown/missing",
  ]) {
    const output = run(input);
    expect(output.state).toEqual(state);
    expect(output.events[2].exitCode).toBe(2);
  }
  for (const input of ["private input", "/new\n/exit"]) {
    const output = run(input);
    expect(output.state).toEqual(state);
    expect(output.events[2].exitCode).toBe(3);
    expect(JSON.stringify(output.events)).not.toContain(input);
  }
});

test("local commands work when the configured model was removed", () => {
  const missing = { ...context, profileModel: modelIdSchema.parse("removed/model") };
  const step = runCommand({ context: missing, state, requestId, input: "/status" });
  expect(step.events[1]).toMatchObject({ type: "status", model: null });
  expect(step.events[2].exitCode).toBe(0);
  expect(
    runCommand({ context: missing, state, requestId, input: "/help" }).events[2].exitCode,
  ).toBe(0);
});

test("the picker explains a blocked model and the controller enforces the same policy", () => {
  const blocked = modelIdSchema.parse("openai/gpt-5-mini");
  const restricted = { status: "restricted", reason: "model_policy" } as const;
  const access: CommandContext["access"] = {
    kind: "managed",
    email: "user@example.org",
    preference: null,
    availability: new Map([[blocked, { ask: restricted, plan: restricted, code: restricted }]]),
  };
  const managed = { ...context, access };
  const list = runCommand({ context: managed, state, requestId, input: "/model" }).events[1];
  if (list.type !== "models") throw new Error(list.type);
  expect(list.items.find((item) => item.id === blocked)?.availability).toEqual(restricted);
  const step = runCommand({ context: managed, state, requestId, input: `/model ${blocked}` });
  expect(step.state).toEqual(state);
  expect(step.events[2].outcome).toBe("invalid");
});
