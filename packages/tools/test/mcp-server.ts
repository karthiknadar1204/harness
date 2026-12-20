import { readdirSync } from "node:fs";
import { createInterface } from "node:readline";

function schema(properties: Record<string, { type: string }>) {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}
const number = { type: "number" };
const tools = [
  {
    name: "add",
    description: "Add two numbers",
    inputSchema: schema({ a: number, b: number }),
    outputSchema: schema({ sum: number }),
  },
  {
    name: "echo",
    description: "Return a text message",
    inputSchema: schema({ message: { type: "string" } }),
  },
  { name: "files", description: "List sandbox inputs", inputSchema: schema({}) },
];
let initialized = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  function reply(result: unknown) {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }
  if (method === "initialize") {
    reply({
      serverInfo: { name: "math", version: "1.0.0" },
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
    });
  } else if (method === "notifications/initialized") {
    initialized = true;
  } else if (!initialized) break;
  else if (method === "tools/list") reply({ tools });
  else if (method === "tools/call") {
    const args = params.arguments;
    if (params.name === "add") {
      const sum = args.a + args.b;
      reply({ content: [{ type: "text", text: String(sum) }], structuredContent: { sum } });
    } else if (params.name === "echo") reply({ content: [{ type: "text", text: args.message }] });
    else if (params.name === "files") {
      const files = readdirSync(".").join(", ");
      const inherited = Boolean(process.env.HARNESS_MCP_PRIVATE);
      reply({ content: [{ type: "text", text: JSON.stringify({ files, inherited }) }] });
    } else reply({ isError: true, content: [{ type: "text", text: "Unknown tool." }] });
  }
}
