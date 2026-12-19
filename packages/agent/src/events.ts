import type { CommandEvents, CommandName, Completion } from "@repo/contracts/events";
import type { OperationKey } from "@repo/contracts/operations";

type Body<T> = T extends unknown ? Omit<T, "sequence" | "version" | "requestId"> : never;
type Output = Body<CommandEvents[1]>;

export function commandEvents(
  requestId: OperationKey,
  command: CommandName,
  output: Output,
  completion: Completion,
): CommandEvents {
  const header = { requestId, version: 1 } as const;
  return [
    { ...header, type: "started", sequence: 1, command },
    { ...header, sequence: 2, ...output },
    { ...header, type: "finished", sequence: 3, ...completion },
  ];
}

export function failedCommand(requestId: OperationKey, text: string) {
  return commandEvents(
    requestId,
    "invalid",
    { type: "message", text },
    { outcome: "error", exitCode: 1 },
  );
}

export function stopEvents(requestId: OperationKey, exitCode: 129 | 130 | 141 | 143) {
  if (exitCode === 129 || exitCode === 141)
    return commandEvents(
      requestId,
      "disconnect",
      { type: "message", text: "Connection closed." },
      { outcome: "disconnected", exitCode },
    );
  return commandEvents(
    requestId,
    "cancel",
    { type: "message", text: "Cancelled." },
    { outcome: "cancelled", exitCode },
  );
}
