import { expect, test } from "bun:test";
import { allowedCommand } from "../src/commands.ts";
import { decide } from "../src/decide.ts";

test("only Code can request a write or an isolated process and all modes refuse network", () => {
  for (const mode of ["ask", "plan", "code"] as const) {
    expect(decide(mode, "read", false)).toBe("allow");
    for (const permission of ["create", "edit", "execute"] as const) {
      expect(decide(mode, permission, false)).toBe(mode === "code" ? "approve" : "deny");
      expect(decide(mode, permission, true)).toBe("deny");
    }
  }
  expect(decide("admin", "read", false)).toBe("deny");
  expect(decide("code", "shell", false)).toBe("deny");
  expect(decide("code", "read", true)).toBe("deny");
});

test("execution permits only the fixed runtime and an explicit snapshot entry point", () => {
  expect(allowedCommand("bun", ["--version"], [])).toBe(true);
  expect(allowedCommand("bun", ["./app.ts"], ["app.ts"])).toBe(true);
  expect(allowedCommand("bun", ["test", "./test/a.test.ts"], ["test/a.test.ts", "src/a.ts"])).toBe(
    true,
  );
  expect(allowedCommand("sh", ["./app.ts"], ["app.ts"])).toBe(false);
  for (const args of [
    ["test"],
    ["test", "./other.ts"],
    ["-e", "1"],
    ["run", "app.ts"],
    ["./app.ts", "--config=foo"],
    ["./../app.ts"],
  ]) {
    expect(allowedCommand("bun", args, ["app.ts"])).toBe(false);
  }
});
