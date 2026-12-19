import { expect, test } from "bun:test";
import { terminalFixture } from "./pty.ts";

const endpoint = process.env.HARNESS_TEST_LOCAL_URL;
const model = process.env.HARNESS_TEST_LOCAL_MODEL;
if (endpoint && model) {
  test("compiled exec persists the exact stream, rejects key reuse and scopes usage to the conversation", () => {
    using t = terminalFixture();
    const args = [
      "exec",
      "--trust-root",
      t.repo,
      "--provider",
      "local",
      "--model",
      model,
      "--base-url",
      endpoint,
    ];
    const submit = (key: string, input: string) =>
      t.launch(t.repo, [...args, "--json", "--request-id", key, input], null);
    const prompt = "Reply with just the word OK.";
    const initial = submit("request-1", prompt);
    expect(initial.code).toBe(0);
    expect(initial.text).toContain('"type":"text"');
    expect(initial.text).toContain('"type":"finish"');
    expect(submit("request-1", prompt)).toEqual(initial);
    expect(submit("request-1", "different").text).toContain('"code":"conflict"');
    expect(submit("request-2", prompt).code).toBe(0);
    const usage = t.launch(t.repo, [...args, "/usage"], null);
    expect(usage.text).toContain("request-1");
    expect(usage.text).toContain("request-2");
    expect(usage.text.match(/cost unknown/g)).toHaveLength(2);
    expect(t.launch(t.repo, [...args, "/new"], null).code).toBe(0);
    expect(t.launch(t.repo, [...args, "/usage"], null).text).toContain("No usage");
  }, 30000);
}
