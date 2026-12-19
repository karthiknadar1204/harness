import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localDocker } from "../src/process.ts";
import { runSandbox, sandboxImage } from "../src/sandbox.ts";

const client = localDocker();
function docker(args: string[]) {
  if (!client) throw new Error("Local Docker client required");
  return Bun.spawnSync([client, "--host=unix:///var/run/docker.sock", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 5000,
  });
}

const installed = Boolean(client) && docker(["image", "inspect", sandboxImage]).success;
const live = test.skipIf(!installed);

function request(text: string) {
  return {
    command: "bun",
    args: ["src/check.ts"],
    files: [{ path: "src/check.ts", text }],
    signal: new AbortController().signal,
    timeoutMs: 5000,
    maxOutputBytes: 8192,
  };
}

test("execution fails closed for invalid requests and without local isolation", async () => {
  if (process.env.HARNESS_REQUIRE_SANDBOX === "1") expect(installed).toBe(true);
  const action = request("console.log('never')");
  const bad = [
    { ...action, command: "/bin/sh" },
    { ...action, files: [{ path: "../escape.ts", text: "bad" }] },
    { ...action, files: [{ path: "/escape.ts", text: "bad" }] },
    { ...action, files: [...action.files, ...action.files] },
    { ...action, files: [{ path: "oversize", text: "x".repeat(1024 * 1024 + 1) }] },
    { ...action, maxOutputBytes: Number.NaN },
    { ...action, timeoutMs: 0 },
  ];
  if (!installed) bad.push(action);
  for (const input of bad) {
    expect(await runSandbox(input)).toEqual({
      kind: "unavailable",
      exitCode: null,
      stdout: "",
      stderr: "",
    });
  }
  expect((await runSandbox({ ...action, signal: AbortSignal.abort() })).kind).toBe("cancelled");
});

live(
  "a child only receives selected read-only files, no host environment and no external network",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "harness-isolation-"));
    const original = process.env.HARNESS_PRIVATE_TEST;
    try {
      process.env.HARNESS_PRIVATE_TEST = "private";
      const git = Bun.spawnSync(["git", "init", root]);
      expect(git.success).toBe(true);
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, ".env"), "secret");
      const source = `
      import {existsSync,readFileSync,readdirSync,writeFileSync} from "node:fs";
      const writable=(path)=>{try{writeFileSync(path,"change");return true;}catch{return false;}};
      const status=readFileSync("/proc/self/status","utf8");
      console.log(JSON.stringify({
        cwd:process.cwd(),uid:process.getuid(),routes:readFileSync("/proc/net/route","utf8").trim().split("\\n").slice(1),
        home:process.env.HOME,secret:process.env.HARNESS_PRIVATE_TEST,
        files:readdirSync(".").sort(),docker:existsSync("/var/run/docker.sock"),
        privileges:status.match(/NoNewPrivs:\\s+(\\d+)/)?.[1],
        capabilities:status.match(/CapEff:\\s+([0-9a-f]+)/)?.[1],
        edited:writable("src/check.ts"),created:writable("/workspace/extra"),root:writable("/etc/hosts"),
        scratch:writable("/tmp/scratch"),value:readFileSync("input.txt","utf8"),
      }));
      console.error("Error: check failed");
      process.exit(7);
    `;
      const file = join(root, "src", "check.ts");
      writeFileSync(file, source);
      const input = request(readFileSync(file, "utf8"));
      input.files.push({ path: "input.txt", text: "approved text" });
      const result = await runSandbox(input);
      expect(result.kind).toBe("completed");
      expect(result.exitCode).toBe(7);
      expect(result.stderr).toBe("Error: check failed\n");
      expect(JSON.parse(result.stdout)).toEqual({
        cwd: "/workspace",
        uid: 65534,
        routes: [],
        home: "/tmp",
        files: ["input.txt", "src"],
        docker: false,
        privileges: "1",
        capabilities: "0000000000000000",
        edited: false,
        created: false,
        root: false,
        scratch: true,
        value: "approved text",
      });
      expect(readFileSync(file, "utf8")).toBe(source);
    } finally {
      if (original === undefined) delete process.env.HARNESS_PRIVATE_TEST;
      else process.env.HARNESS_PRIVATE_TEST = original;
      rmSync(root, { recursive: true, force: true });
    }
  },
  45_000,
);

live(
  "one byte budget covers both output streams and terminates a noisy child",
  async () => {
    const result = await runSandbox({
      ...request(`
    import {writeSync} from "node:fs";
    while(true){writeSync(1,"😀".repeat(128));writeSync(2,"b".repeat(512));}
  `),
      maxOutputBytes: 1537,
    });
    expect(result.kind).toBe("output-limit");
    expect(result.exitCode).toBeNull();
    const count = Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr);
    expect(count).toBeGreaterThan(1532);
    expect(count).toBeLessThanOrEqual(1537);
  },
  15000,
);

live(
  "a timed out child leaves no running process",
  async () => {
    const result = await runSandbox({
      ...request('console.log("ready"); setInterval(()=>{},1000);'),
      timeoutMs: 1000,
    });
    expect(result.kind).toBe("timeout");
    expect(result.exitCode).toBeNull();
  },
  15000,
);

live(
  "aborting a process also kills detached descendants and removes its container",
  async () => {
    const tag = crypto.randomUUID();
    const stop = new AbortController();
    const action = request(`
    Bun.spawn(["/usr/local/bin/bun","-e","setInterval(()=>{},1000)",process.argv.at(-1)],{detached:true});
    setInterval(()=>{},1000);
  `);
    action.args.push(tag);
    const running = runSandbox({ ...action, signal: stop.signal, timeoutMs: 12000 });
    let container: string | undefined;
    try {
      const deadline = Date.now() + 8000;
      while (!container && Date.now() < deadline) {
        await Bun.sleep(100);
        const rows = docker([
          "ps",
          "--no-trunc",
          "--filter",
          "name=harness-sandbox-",
          "--format",
          "{{.ID}} {{.Command}}",
        ]).stdout.toString();
        const id = rows
          .split("\n")
          .find((line) => line.includes(tag))
          ?.split(" ")[0];
        if (!id) continue;
        const top = docker(["top", id, "-eo", "pid,args"]).stdout.toString();
        if (top.includes("setInterval(")) container = id;
      }
    } finally {
      stop.abort();
    }
    const result = await running;
    expect(container).toBeDefined();
    expect(result.kind).toBe("cancelled");
    expect(result.exitCode).toBeNull();
    const remaining = docker(["ps", "--all", "--no-trunc", "--format", "{{.ID}}"]);
    expect(remaining.success).toBe(true);
    expect(remaining.stdout.toString()).not.toContain(String(container));
  },
  20000,
);
