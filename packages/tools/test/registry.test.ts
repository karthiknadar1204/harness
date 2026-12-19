import { expect, test } from "bun:test";
import { parseTool, registry } from "../src/registry.ts";

test("only declared tool inputs can cross the boundary", () => {
  const read = { tool: "read", path: "README.md" } as const;
  expect(parseTool(read)).toEqual(read);
  for (const input of [
    null,
    {},
    { tool: "shell" },
    { ...read, mode: "code" },
    { ...read, approved: true },
    { ...read, root: "/" },
    { ...read, account: "admin" },
    { tool: "create", path: "a", text: "x".repeat(4097) },
    { tool: "run", command: "bun", args: [], files: [], network: "off" },
  ]) {
    expect(parseTool(input)).toBeNull();
  }
  expect(registry.run.permission).toBe("execute");
  expect(registry.run.root).toBe("snapshot");
  expect(registry.create.root).toBe("workspace");
  expect(registry.read.limitBytes).toBe(65536);
});
