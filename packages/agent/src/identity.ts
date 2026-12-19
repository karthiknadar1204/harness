import { randomUUID } from "node:crypto";
import { operationKeySchema, turnIntentSchema } from "@repo/contracts/operations";

export function createSubmission(input: { requestId: string | undefined; intent: unknown }) {
  const key = operationKeySchema.parse(input.requestId ?? randomUUID());
  const intent = turnIntentSchema.parse(input.intent);
  return { key, intent };
}

export type Submission = ReturnType<typeof createSubmission>;
