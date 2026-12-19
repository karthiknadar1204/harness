import { type Component, Input, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { disabledReason } from "@repo/agent";
import type { CommandEvents } from "@repo/contracts/events";
import { modelLabel } from "../render/command.ts";
import { accent, emphasis, muted, warning } from "./editor.ts";

type Models = Extract<CommandEvents[1], { type: "models" }>;

export function modelPicker(
  { items, active }: Models,
  choose: (input: string) => void,
  cancel: () => void,
) {
  const search = new Input({ prompt: "Find  ", placeholder: "Filter by model or provider" });
  let matches = items;
  let cursor = Math.max(
    0,
    items.findIndex((item) => item.id === active),
  );
  function handleInput(data: string) {
    if (matchesKey(data, "escape")) return cancel();
    if (matchesKey(data, "up") || matchesKey(data, "down")) {
      const step = matchesKey(data, "up") ? -1 : 1;
      if (matches.length) cursor = (cursor + step + matches.length) % matches.length;
      return;
    }
    if (matchesKey(data, "enter")) {
      const item = matches[cursor];
      if (item && !disabledReason(item)) choose(`/model ${item.id}`);
      return;
    }
    search.handleInput(data);
    const filter = search.getValue().trim().toLowerCase();
    matches = items.filter((item) => item.id.toLowerCase().includes(filter));
    cursor = 0;
  }

  function render(width: number) {
    const limit = Math.min(8, Math.max(1, (process.stdout.rows || 24) - 8));
    const first = Math.max(0, Math.min(cursor - Math.floor(limit / 2), matches.length - limit));
    const rows = matches.slice(first, first + limit).map((item, index) => {
      const focused = cursor === first + index;
      const label = `${focused ? "›" : " "} ${item.id}${item.id === active ? "  ✓" : ""}`;
      const line = truncateToWidth(label, width);
      if (focused) return accent(emphasis(line));
      return disabledReason(item) ? muted(line) : line;
    });
    const item = matches[cursor];
    const tokens = item?.contextWindow?.toLocaleString("en-US");
    const info = item
      ? `${modelLabel(item)} · ${tokens ?? "Unknown"} context`
      : "No matching models";
    const detail = item && disabledReason(item) ? warning(info) : muted(info);
    return [
      truncateToWidth(emphasis(`Select a model  ·  ${matches.length} matches`), width),
      ...search.render(width),
      ...rows,
      truncateToWidth(detail, width),
      truncateToWidth(muted("↑↓ move   Enter select   Esc cancel"), width),
    ];
  }

  return {
    get focused() {
      return search.focused;
    },
    set focused(value: boolean) {
      search.focused = value;
    },
    render,
    handleInput,
    invalidate: () => search.invalidate(),
  } satisfies Component & { focused: boolean };
}
