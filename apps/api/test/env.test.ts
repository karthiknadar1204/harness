import { expect, test } from "bun:test";
import { parseEnvironment } from "../src/env.ts";

const valid = {
  DATABASE_URL: "postgres://localhost/harness",
  BETTER_AUTH_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: crypto.randomUUID(),
  GITHUB_CLIENT_ID: "harness",
  GITHUB_CLIENT_SECRET: crypto.randomUUID(),
};

test("accepts a local development origin or secure public origin", () => {
  expect(parseEnvironment(valid).PORT).toBe(3001);
  const settings = parseEnvironment({ ...valid, BETTER_AUTH_URL: "https://example.com/" });
  expect(settings.BETTER_AUTH_URL).toBe("https://example.com");
});

test("reports only invalid setting names when server credentials are missing", () => {
  expect(() =>
    parseEnvironment({ ...valid, BETTER_AUTH_SECRET: "short", GITHUB_CLIENT_ID: "" }),
  ).toThrow("Missing or invalid API settings: BETTER_AUTH_SECRET, GITHUB_CLIENT_ID.");
});

test("rejects credentials in origins, insecure deployments and invalid database URLs", () => {
  for (const BETTER_AUTH_URL of [
    "http://example.com",
    "https://example.com/device",
    "https://user:password@example.com",
    "https://example.com?code=1",
    "not-a-url",
  ]) {
    expect(() => parseEnvironment({ ...valid, BETTER_AUTH_URL })).toThrow("BETTER_AUTH_URL");
  }
  expect(() => parseEnvironment({ ...valid, DATABASE_URL: "file:///db" })).toThrow("DATABASE_URL");
});

test("the optional deployment allowlist accepts only complete interactive model IDs", () => {
  expect(parseEnvironment(valid).HARNESS_ALLOWED_MODELS).toBeUndefined();
  const settings = parseEnvironment({
    ...valid,
    HARNESS_ALLOWED_MODELS: "openai/gpt-5-mini, anthropic/claude-sonnet-4.6",
  });
  expect(settings.HARNESS_ALLOWED_MODELS?.join(",")).toBe(
    "openai/gpt-5-mini,anthropic/claude-sonnet-4.6",
  );
  for (const HARNESS_ALLOWED_MODELS of [
    "",
    " ",
    "malformed",
    "x/y,",
    "x/y,,a/b",
    "x/*",
    "x/y-batch",
  ]) {
    expect(() => parseEnvironment({ ...valid, HARNESS_ALLOWED_MODELS })).toThrow(
      "HARNESS_ALLOWED_MODELS",
    );
  }
});
