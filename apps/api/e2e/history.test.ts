import { expect } from "bun:test";
import { confirm } from "./device.ts";
import { deviceTest } from "./fixture.ts";
import { events, type Terminal } from "./terminal.ts";

async function history(terminal: Terminal, scope: "account" | "local", input: string) {
  const { output, outcome } = events(await terminal.execProject(scope, crypto.randomUUID(), input));
  expect(outcome).toBe("success");
  if (output.type !== "message") throw new Error("Expected a history result.");
  return output.text;
}

async function current(terminal: Terminal) {
  const result = await terminal.execProject("account", crypto.randomUUID(), "/status");
  const { output } = events(result);
  if (output.type !== "status") throw new Error("Expected project status.");
  return output.conversationId;
}

deviceTest(
  "history and interactive resume follow the verified account across fresh logins",
  async ({ page, otherPage, terminal }) => {
    await confirm(page, terminal, "Approve");
    const owner = await current(terminal);
    const prompt = "Inspect project receipts";
    const saved = await terminal.execProject("account", crypto.randomUUID(), prompt);
    expect(events(saved).outcome).toBe("unavailable");
    expect(await history(terminal, "account", "/search receipts")).toContain(prompt);
    expect((await terminal.exec("logout", terminal.origin)).exit).toBe(0);
    const hidden = await terminal.execProject("account", crypto.randomUUID(), "/history");
    expect(hidden.exit).toBe(1);
    expect(hidden.stdout).toBe("");
    expect(hidden.stderr).toContain("Not signed in");
    expect(await history(terminal, "local", "/sessions")).not.toContain(owner);
    expect(await history(terminal, "local", "/search receipts")).not.toContain(prompt);

    await confirm(otherPage, terminal, "Approve");
    const other = await current(terminal);
    const sessions = await history(terminal, "account", "/sessions");
    expect(sessions).toContain(other);
    expect(sessions).not.toContain(owner);
    expect(await history(terminal, "account", "/search receipts")).not.toContain(prompt);
    const denied = await terminal.interactive(["resume", owner], []);
    expect(denied.exit).toBe(1);
    expect(denied.stdout).toContain("Conversation unavailable");
    expect(denied.stdout).not.toContain(prompt);
    expect(await current(terminal)).toBe(other);
    expect((await terminal.exec("logout", terminal.origin)).exit).toBe(0);

    await confirm(page, terminal, "Approve");
    const restored = await history(terminal, "account", "/sessions");
    expect(restored).toContain(owner);
    expect(restored).not.toContain(other);
    expect(await history(terminal, "account", "/history")).toContain(prompt);
    expect(await history(terminal, "account", "/search receipts")).toContain(prompt);
    const reopened = await terminal.interactive(
      ["resume", owner],
      [
        { expect: "Resumed conversation" },
        { expect: prompt },
        { send: "/history\r" },
        { expect: prompt },
        { send: "/exit\r" },
        { expect: "Goodbye." },
      ],
    );
    expect(reopened.stderr).toBe("");
    expect(reopened.exit).toBe(0);
    expect(reopened.stdout).not.toContain(other);
  },
);
