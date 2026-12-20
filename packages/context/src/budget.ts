import {
  type GenerationRequest,
  maxInputBytes,
  maxOutputTokens,
} from "@repo/contracts/generations";

type Message = GenerationRequest["messages"][number];
export type Item = Message & { source: string };
export type ContextReport = {
  window: number;
  output: number;
  margin: number;
  inputLimit: number;
  estimated: number;
  schema: number;
};

export class ContextLimitError extends RangeError {
  readonly source: string;

  constructor(source: string) {
    super(`${source} exceeds the context budget. Narrow the task or choose a larger model.`);
    this.source = source;
  }
}

export const framingTokens = 256;
const perMessageTokens = 32;

export function inputAllowance(window: number, output: number, schema: number) {
  if (
    !Number.isSafeInteger(window) ||
    window < 1 ||
    !Number.isSafeInteger(output) ||
    output < 1 ||
    output > maxOutputTokens ||
    !Number.isSafeInteger(schema) ||
    schema < 0
  )
    throw new RangeError("Invalid context limits.");

  const margin = Math.ceil(window / 10);
  return { margin, inputLimit: Math.max(0, Math.min(maxInputBytes, window - output - margin)) };
}

export function estimate(item: Message) {
  return Buffer.byteLength(item.content) + perMessageTokens;
}

export function contextBudget(window: number, output: number, schema: number) {
  const { margin, inputLimit } = inputAllowance(window, output, schema);
  let estimated = framingTokens + schema;
  let slots = 48;

  function reserve(...items: Item[]) {
    const tokens = items.reduce((n, item) => n + estimate(item), 0);
    if (estimated + tokens > inputLimit || items.length > slots) return false;
    estimated += tokens;
    slots -= items.length;
    return true;
  }

  function requireItems(source: string, ...items: Item[]) {
    if (!reserve(...items)) throw new ContextLimitError(source);
  }

  return {
    reserve,
    requireItems,
    remaining: () => inputLimit - estimated,
    reason: (messages: number) => (messages > slots ? "message limit" : "input budget"),
    report: (): ContextReport => ({ window, output, margin, inputLimit, estimated, schema }),
  };
}
