import type { GenerationEvent } from "@repo/contracts/generations";
import { generationError } from "../render/command.ts";
import { accent, muted, safeText, warning } from "./editor.ts";

const previewLimit = 32768;

export function generationOutput() {
  let text = "";
  let remainingLines = 512;
  let truncated = false;
  let proposed = false;
  let outcome = "";
  return (event: GenerationEvent) => {
    switch (event.type) {
      case "text": {
        if (truncated) break;
        const lines = event.text.split("\n", remainingLines + 1);
        if (lines.length > remainingLines) {
          lines.pop();
          truncated = true;
        }
        remainingLines -= lines.length - 1;
        const chunk = safeText(lines.join("\n│ "));
        const remaining = previewLimit - text.length;
        truncated ||= chunk.length > remaining;
        text += chunk.slice(0, remaining).toWellFormed();
        break;
      }
      case "tool":
        proposed = true;
        break;
      case "finish":
        outcome =
          event.reason === "length" ? warning("Output token limit reached.") : muted("Complete.");
        break;
      case "error":
        outcome = warning(generationError(event.code));
        break;
    }
    return [
      text && accent("Untrusted model output"),
      text && `│ ${text}`,
      truncated && muted("… Preview truncated."),
      proposed && warning("Tool proposal received. No tool was run."),
      outcome,
    ]
      .filter(Boolean)
      .join("\n");
  };
}
