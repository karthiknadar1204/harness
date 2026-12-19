import { expect } from "bun:test";
import type { Terminal } from "../e2e/terminal.ts";
export async function approveTerminal(terminal: Terminal, headers: Headers) {
  const { code, child, stderr } = await terminal.login();
  const device = `${terminal.origin}/api/auth/device`;
  try {
    const claim = await fetch(`${device}?user_code=${code}`, { headers });
    expect(claim.ok).toBe(true);
    const approval = new Headers(headers);
    approval.set("content-type", "application/json");
    const response = await fetch(`${device}/approve`, {
      method: "POST",
      headers: approval,
      body: JSON.stringify({ userCode: code }),
    });
    expect(response.ok).toBe(true);
    expect(await child.exited).toBe(0);
    expect((await stderr).length).toBe(0);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}
