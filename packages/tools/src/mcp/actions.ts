import { fingerprint } from "@repo/contracts/operations";
import { filterSecrets } from "@repo/policy";
import { runSandbox, sandboxImage } from "@repo/workspace/sandbox";
import type { ActionResult, ReviewedAction } from "../action.ts";
import client from "./client.mjs" with { type: "text" };
import { configuration, serverSnapshot } from "./config.ts";
import {
  argumentsObject,
  catalogue,
  definition,
  identifier,
  matches,
  quoted,
  renderResult,
} from "./schema.ts";

const timeoutMs = 10_000;
const maxOutputBytes = 65536;

export function mcpServers(configDir: string, profile: string) {
  const { servers, root } = configuration(configDir, profile);
  const lines = servers.map((entry) => `${entry.name} · ${quoted(entry.description)}`);
  return [
    "MCP servers · on demand",
    ...(lines.length
      ? lines
      : [
          `No servers. Add a private ${root}/servers.json and a self-contained Bun script.`,
          '{"servers":[{"name":"math","description":"Arithmetic","file":"math.ts"}]}',
          "Directory 0700 · files 0600",
        ]),
    "/tools <server> [query] · /tool <server>/<name> [JSON object]",
  ].join("\n");
}

function parse(input: string) {
  const text = input.trim();
  if (
    /[\p{C}\p{Zl}\p{Zp}]/u.test(text) ||
    Buffer.byteLength(text) > 4096 ||
    filterSecrets(text) !== text
  )
    throw new Error("Use a single visible command of up to 4096 bytes without credentials.");
  const list = /^\/tools +([\w-]+)(?: +(.{1,128}))?$/.exec(text);
  if (list?.[1]) return { server: list[1], query: list[2] ?? "", name: null, args: null };
  const call = /^\/tool +([\w-]+)\/([\w.-]+)(?: +(.+))?$/.exec(text);
  if (!call?.[1] || !identifier.safeParse(call[2]).success || !call[2])
    throw new Error("Use /tools <server> [query] or /tool <server>/<name> [JSON object].");
  const [, server, name, raw] = call;
  let args = null;
  if (raw) {
    try {
      args = argumentsObject.parse(JSON.parse(raw));
      const values = Object.values(args);
      if (
        filterSecrets(JSON.stringify(args)) !== JSON.stringify(args) ||
        values.some(
          (value) =>
            typeof value === "string" &&
            (!value.isWellFormed() || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)),
        )
      )
        throw new Error();
    } catch {
      throw new Error(
        "Provide a JSON object with visible string, boolean or number values and no credentials.",
      );
    }
  }
  return { server, name, args, query: null };
}
type Request = ReturnType<typeof parse>;

async function exchange(source: string, request: object, signal: AbortSignal): Promise<unknown> {
  const result = await runSandbox({
    command: "bun",
    args: ["client.mjs"],
    files: [
      { path: "client.mjs", text: client },
      { path: "server.ts", text: source },
      { path: "request.json", text: JSON.stringify(request) },
    ],
    signal,
    timeoutMs,
    maxOutputBytes,
  });
  if (result.exitCode !== 0 || signal.aborted) throw new Error();
  return JSON.parse(result.stdout);
}

function search(server: string, tools: ReturnType<typeof catalogue.parse>, query: string) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const selected = tools.filter(({ name, description }) => {
    const haystack = `${name} ${description ?? ""}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
  const lines = selected
    .slice(0, 12)
    .map(
      ({ name, description }) => `${server}/${name} · ${quoted((description ?? "").slice(0, 180))}`,
    );
  if (!lines.length) lines.push("No matching tools.");
  if (selected.length > lines.length) lines.push("Use a narrower query for more tools.");
  return lines.join("\n");
}

function failure(text: string): ActionResult {
  return { status: "failed", text };
}

async function execute(
  request: Request,
  read: () => string,
  signal: AbortSignal,
): Promise<ActionResult> {
  const { server, name, args, query } = request;
  const raw = await exchange(read(), {}, signal);
  const tools = catalogue.parse(raw);
  const label = "MCP · Untrusted data · ";
  if (query !== null)
    return { status: "completed", text: `${label + server}\n${search(server, tools, query)}` };
  const index = tools.findIndex((tool) => tool.name === name);
  if (index < 0 || !Array.isArray(raw))
    return failure("MCP tool unavailable. Search /tools again.");
  const selected = definition.safeParse(raw[index]);
  if (!selected.success)
    return failure("Unsupported tool schema. Use an object with scalar fields.");
  const detail = `${label + server}/${name}\n`;
  if (args === null) {
    const schema = JSON.stringify(selected.data);
    if (Buffer.byteLength(schema) > 6000 || filterSecrets(schema) !== schema)
      return failure("Schema exceeds disclosure limits.");
    return { status: "completed", text: detail + schema };
  }
  if (!matches(selected.data.inputSchema, args))
    return failure("Arguments do not match the selected MCP tool.");
  const result = await exchange(
    read(),
    { name, arguments: args, definition: JSON.stringify(raw[index]) },
    signal,
  );
  const text = renderResult(result, selected.data);
  if (text === null) return failure("MCP tool failed or returned an invalid or oversized result.");
  return { status: "completed", text: detail + text };
}

export function prepareMcp(configDir: string, profile: string, input: string): ReviewedAction {
  const request = parse(input);
  const snapshot = () => serverSnapshot(configDir, profile, request.server);
  const original = snapshot();
  const checksum = (server: ReturnType<typeof snapshot>) =>
    fingerprint({ server, request, client, sandboxImage, timeoutMs, maxOutputBytes });
  const digest = checksum(original);
  function read() {
    const current = snapshot();
    if (checksum(current) !== digest) throw new Error("MCP configuration changed.");
    return current.source.text;
  }
  const { server, name, args, query } = request;
  const operation =
    name === null
      ? `Search ${quoted(query ?? "")}`
      : `${args === null ? "Inspect" : "Call"} ${server}/${name}`;
  return {
    tool: "mcp",
    network: false,
    digest,
    lines: [
      `Server     ${server} · ${original.entry.file} · ${original.source.version.slice(0, 12)}`,
      `Operation  ${operation}`,
      ...(args ? [`Arguments  ${JSON.stringify(args)}`] : []),
      "Sandbox    Offline Bun · no project files or credentials",
      `Limits     ${args ? "2 sessions" : "1 session"} · ${timeoutMs / 1000}s and ${maxOutputBytes} bytes each`,
    ],
    async run(_id, signal) {
      try {
        return await execute(request, read, signal);
      } catch {
        return failure(
          signal.aborted
            ? "MCP operation cancelled."
            : "MCP unavailable. Check the approval, local Docker sandbox and server protocol.",
        );
      }
    },
  };
}
