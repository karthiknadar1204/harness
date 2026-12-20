import type { inspectionFormats } from "@repo/contracts/generations";
import { filterSecrets } from "@repo/policy";
import { type Evidence, source, type ToolWorkspace } from "@repo/tools";
import type { z } from "zod";

type Review = z.infer<typeof inspectionFormats.review>["result"];
export type ReviewQuote = { source: string; requirement: string };

function detail(value: string) {
  const text = filterSecrets(value).trim();
  if (text.includes("[REDACTED]") || !text) throw new Error("Missing review evidence.");
  return text;
}

export function reviewAnswer({ summary, findings, references }: Review) {
  const parts = [
    findings?.length ? "Source analysis" : "Source analysis · No defect established",
    detail(summary),
  ];
  const quotes: ReviewQuote[] = [];
  for (const finding of findings ?? []) {
    const expected = detail(finding.expected);
    const inferred = detail(finding.inferred);
    if (expected === inferred || Number(expected) === Number(inferred))
      throw new Error("No difference in behavior.");
    const source = detail(finding.source);
    const requirement = detail(finding.requirement);
    if (source === requirement) throw new Error("Missing independent requirement.");
    quotes.push({ source, requirement });
    parts.push(
      "",
      "Possible defect · Unverified",
      `Input · ${detail(finding.input)}`,
      `Expected · ${expected}`,
      `Inferred · ${inferred}`,
      `Countercheck · ${detail(finding.countercheck)}`,
    );
  }
  return { answer: parts.join("\n"), references, quotes };
}

export function verifyQuotes(
  workspace: ToolWorkspace,
  files: Evidence[],
  quotes: ReviewQuote[],
  question: string,
) {
  const missing = new Set(quotes.map((quote) => quote.source));
  const prompt = filterSecrets(question);
  for (const { requirement } of quotes) {
    if (!prompt.includes(requirement)) missing.add(requirement);
  }
  for (const file of files) {
    if (!missing.size) return;
    const { lines, version } = source(workspace, file.path);
    if (version !== file.version) throw new Error("Review source changed.");
    for (const line of lines.slice(file.start - 1, file.end)) missing.delete(line.trim());
  }
  if (missing.size) throw new Error("Missing review source.");
}
