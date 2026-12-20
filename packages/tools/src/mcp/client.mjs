const request = await Bun.file("request.json").json();
const child = Bun.spawn(["/usr/local/bin/bun", "--no-env-file", "server.ts"], {
  stdin: "pipe",
  stdout: "pipe",
  stderr: "ignore",
  env: { HOME: "/tmp", PATH: "/usr/local/bin:/usr/bin:/bin" },
});
async function* responses() {
  let available = 65536;
  let pending = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const bytes of child.stdout) {
    available -= bytes.byteLength;
    if (available < 0) throw new Error("Output exceeded limit.");
    pending += decoder.decode(bytes, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines) yield JSON.parse(line);
  }
}
const stream = responses();
let id = 0;
async function send(value) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
  await child.stdin.flush();
}
async function call(method, params) {
  await send({ id: ++id, method, params });
  while (true) {
    const { value: message, done } = await stream.next();
    if (done) break;
    if (message?.jsonrpc !== "2.0" || "error" in message) break;
    if (!("id" in message) && message.method?.startsWith("notifications/")) continue;
    if (
      message.id !== id ||
      "method" in message ||
      !message.result ||
      typeof message.result !== "object"
    )
      break;
    return message.result;
  }
  throw new Error("Invalid MCP response.");
}
async function run() {
  const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
  const hello = await call("initialize", {
    protocolVersion: versions[0],
    capabilities: {},
    clientInfo: { name: "harness", version: "0.1.0" },
  });
  const capability = hello.capabilities?.tools;
  if (
    !versions.includes(hello.protocolVersion) ||
    !capability ||
    typeof capability !== "object" ||
    Array.isArray(capability) ||
    typeof hello.serverInfo?.name !== "string" ||
    typeof hello.serverInfo.version !== "string"
  )
    throw new Error("Tool capability required.");
  await send({ method: "notifications/initialized" });
  const tools = [];
  const cursors = new Set();
  let cursor;
  do {
    const page = await call("tools/list", cursor ? { cursor } : {});
    if (!Array.isArray(page.tools) || tools.length + page.tools.length > 64)
      throw new Error("Invalid tool list.");
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor === undefined) break;
    if (typeof cursor !== "string" || !cursor || cursors.has(cursor) || cursors.size === 3)
      throw new Error("Invalid cursor.");
    cursors.add(cursor);
  } while (cursor);
  if (!request.name) return tools;
  const selected = tools.filter((tool) => tool.name === request.name);
  if (selected.length !== 1 || JSON.stringify(selected[0]) !== request.definition)
    throw new Error("Tool changed.");
  return call("tools/call", { name: request.name, arguments: request.arguments });
}
try {
  const response = await run();
  await Bun.write(Bun.stdout, JSON.stringify(response));
} finally {
  child.stdin.end();
  child.kill();
}
