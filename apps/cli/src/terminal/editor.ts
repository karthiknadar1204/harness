import { Editor, type TUI } from "@earendil-works/pi-tui";
import { printable } from "../render.ts";

function style(code: number) {
  return (text: string) =>
    process.env.NO_COLOR === undefined ? `\x1b[${code}m${text}\x1b[0m` : text;
}
export const accent = style(36);
export const muted = style(2);
export const warning = style(33);
export const emphasis = style(1);

export function safeText(text: string) {
  return text.replace(/[^\n\p{Join_Control}]+/gu, printable);
}

export function promptEditor(tui: TUI, history: string[], submit: (input: string) => void) {
  const editor = new Editor(
    tui,
    {
      borderColor: accent,
      selectList: {
        selectedPrefix: accent,
        selectedText: emphasis,
        description: muted,
        scrollInfo: muted,
        noMatch: warning,
      },
    },
    { paddingX: 1 },
  );
  for (const input of history) editor.addToHistory(safeText(input));
  editor.onSubmit = submit;
  return editor;
}
