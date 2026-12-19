import { chatProvider } from "./chat.ts";

export function localProvider(baseURL: string) {
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}(?:\/v1)?\/?$/i.test(baseURL)) {
    throw new Error("Use a loopback HTTP origin with an explicit port and optional /v1 path.");
  }
  const url = URL.parse(baseURL);
  if (!url) throw new Error("Invalid local provider port.");
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return chatProvider({ kind: "local", origin: url.origin });
}
