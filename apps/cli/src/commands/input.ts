import { maxPromptLength } from "@repo/contracts/operations";

export function requireTrustedRoot(root: string, supplied: string | undefined) {
  if (supplied !== root)
    throw new Error("--trust-root must match the exact canonical project root.");
}

export async function readPrompt(stream: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  for await (const chunk of stream) {
    const end = process.stdin.isTTY ? chunk.indexOf(10) : -1;
    text += decoder.decode(end < 0 ? chunk : chunk.subarray(0, end + 1), { stream: true });
    if (text.length > maxPromptLength + 2)
      throw new Error(`Maximum prompt length is ${maxPromptLength}.`);
    if (end >= 0) break;
  }
  return (text + decoder.decode()).replace(/\r?\n$/, "");
}
