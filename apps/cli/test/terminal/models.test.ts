import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalogueSchema, modelSchema } from "@repo/contracts/models";
import { fingerprint } from "@repo/contracts/operations";
import { bundledCatalogue } from "@repo/models/catalogue";
import { z } from "zod";
import { executable, run } from "./fixture.ts";

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "harness models "));
  homes.push(home);
  const project = join(home, "workspace");
  const cache = join(home, "cache");
  const config = join(home, "settings", "harness");
  mkdirSync(project);
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "settings.json"), "invalid JSON");

  function models(...args: string[]) {
    const { exitCode, stdout, stderr } = Bun.spawnSync([executable, "models", ...args], {
      cwd: project,
      env: {
        HOME: home,
        HARNESS_URL: "invalid",
        XDG_CONFIG_HOME: join(home, "settings"),
        XDG_CACHE_HOME: cache,
        HTTPS_PROXY: "http://127.0.0.1:1",
      },
      stdin: "ignore",
      timeout: 5_000,
    });
    return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
  }
  return { home, project, cache, models };
}

const listingSchema = z.strictObject({
  ...catalogueSchema.shape,
  source: z.enum(["network", "cache", "bundled"]),
  ageMs: z.int().nonnegative(),
  models: z
    .array(
      modelSchema.safeExtend({
        codeCapability: z.enum(["unverified", "unknown", "unsupported"]),
      }),
    )
    .min(1),
});

test("the public listing works offline without reading settings, login or project state", () => {
  const { home, project, cache, models } = fixture();
  const table = models();
  expect(table.exitCode).toBe(0);
  expect(table.stderr).toBe("");
  expect(table.stdout).toContain("bundled");
  expect(table.stdout).toContain("age ");
  expect(table.stdout).toMatch(/Model ID\s+Context\s+Max output\s+Code mode/);
  expect(table.stdout).toContain("unverified");
  const json = models("--json");
  expect(json.exitCode).toBe(0);
  expect(json.stderr).toBe("");
  const listing = listingSchema.parse(JSON.parse(json.stdout));
  const snapshot = bundledCatalogue();
  expect(listing.source).toBe("bundled");
  expect(listing.revision).toBe(snapshot.revision);
  expect(listing.fetchedAt).toBe(snapshot.fetchedAt);
  expect(listing.models.map(({ codeCapability, ...model }) => model)).toEqual(snapshot.models);
  for (const model of listing.models) {
    expect(table.stdout).toContain(model.id);
    expect(model.pricing.unit).toBe("USD/token");
  }
  expect(readdirSync(project)).toEqual([]);
  expect(existsSync(join(home, ".local", "state"))).toBe(false);
  expect(existsSync(cache)).toBe(false);
});

test("an offline refresh fails cleanly and leaves the current catalogue readable", () => {
  const { cache, models } = fixture();
  const directory = join(cache, "harness", "models-v1");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const [first] = bundledCatalogue().models;
  if (!first) throw new Error("The bundled catalogue must contain a language model.");
  const entry = { ...first, contextWindow: null, maxOutputTokens: null, tags: null };
  const entries = [entry];
  const revision = fingerprint(entries);
  const fetchedAt = Date.now();
  const file = join(directory, `${fetchedAt}-${revision}.json`);
  const data = JSON.stringify({ version: 1, revision, fetchedAt, models: entries });
  writeFileSync(file, data, { mode: 0o600 });

  const failed = models("--json", "--refresh");
  expect(failed.exitCode).toBe(1);
  expect(failed.stdout).toBe("");
  expect(failed.stderr).toContain("Model refresh failed");
  expect(failed.stderr).toContain("cached catalogue");
  expect(readFileSync(file, "utf8")).toBe(data);
  const table = models();
  expect(table.exitCode).toBe(0);
  expect(table.stdout).toMatch(/unknown\s+unknown\s+unknown/);
  const listing = listingSchema.parse(JSON.parse(models("--json").stdout));
  expect(listing.source).toBe("cache");
  expect(listing.revision).toBe(revision);
  expect(listing.models).toEqual([{ ...entry, codeCapability: "unknown" }]);
});

test("model help lists catalogue and queue flags", () => {
  const help = run(["models", "--help"]);
  expect(help.exitCode).toBe(0);
  for (const flag of ["--refresh", "--json", "--model"]) expect(help.stdout).toContain(flag);
});

for (const args of [
  ["models", "--account", "--refresh"],
  ["models", "--cwd", "."],
  ["models", "--model", "foo/bar"],
  ["models", "--json", "--json"],
  ["models", "--refresh", "--refresh"],
  ["models", "private-input"],
  ["queue", "--json"],
  ["queue", "--model="],
  ["queue", "--model", "foo/bar", "--model", "foo/bar"],
  ["--refresh"],
  ["--json"],
  ["--model", "foo/bar", "--model", "foo/bar"],
]) {
  test(`reject invalid catalogue or queue flags · ${args.join(" ")}`, () => {
    const result = run(args);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("private-input");
  });
}

const id = "openai/gpt-5-mini";
for (const args of [
  ["get"],
  ["set", id],
  ["set", "--account"],
  ["get", id, "--account"],
  ["set", id, "--account", "--refresh"],
  ["set", id, id, "--account"],
  ["get", "--account", "--request-id", "K"],
  ["--request-id", "K"],
  ["set", "private-input", "--account"],
  ["set", "provider/model-batch", "--account"],
  ["set", id, "--account", "--request-id", "invalid/key"],
  ["set", id, "--account", "--request-id", "K", "--request-id", "L"],
  ["set", id, "--account", "--account"],
  ["get", "--account", "--json", "--json"],
]) {
  test(`reject preference flags before loading credentials · ${args.join(" ")}`, () => {
    const { models } = fixture();
    const result = models(...args);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("private-input");
    expect(result.stderr).not.toContain("Invalid JSON");
  });
}

test("valid preferences load the profile and help works with invalid settings", () => {
  const { models } = fixture();
  for (const args of [["get"], ["set", id], ["set", id, "--request-id", "K"]]) {
    const result = models(...args, "--account", "--json");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Invalid JSON");
  }
  const help = models("--help");
  expect(help.stdout).toContain("models set");
  expect(help.stdout).toContain("models get");
  expect(help.stdout).toContain("seven days");
});
