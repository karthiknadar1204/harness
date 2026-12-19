import type { CommandEvents } from "@repo/contracts/events";

export function jsonLines(events: CommandEvents) {
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}
