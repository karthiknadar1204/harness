import { requireToken } from "../stream.ts";
import { chatProvider } from "./chat.ts";

export function directProvider(apiKey: string) {
  requireToken(apiKey);
  return chatProvider({ kind: "direct", apiKey });
}
