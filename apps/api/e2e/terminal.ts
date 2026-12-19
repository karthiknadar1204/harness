import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const executable = resolve(import.meta.dir, "../../cli/dist/harness");

export async function createTerminal(origin: string) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "harness-login-")));
  const project = join(home, "project");
  await mkdir(project);
  const profile = crypto.randomUUID();
  const settings = join(home, "harness", "settings.json");
  const selectProfile = (name: string) => Bun.write(settings, JSON.stringify({ profile: name }));
  await selectProfile(profile);

  function run(args: string[], service: string, input: string | null) {
    return Bun.spawn([executable, ...args], {
      cwd: project,
      env: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
        XDG_CONFIG_HOME: home,
        XDG_STATE_HOME: join(home, "state"),
        XDG_CACHE_HOME: join(home, "cache"),
        HARNESS_URL: service,
      },
      stdin: input === null ? "ignore" : Buffer.from(input),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
  }

  async function capture(args: string[], service: string, input: string | null) {
    const child = run(args, service, input);
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exit, stdout, stderr };
  }

  function exec(command: string, service: string) {
    return capture([command], service, null);
  }

  function queue(scope: "account" | "local", requestId: string, input: string) {
    const args = ["queue", "--trust-root", project, "--request-id", requestId];
    if (scope === "account") args.push("--account");
    return capture(args, origin, input);
  }

  async function login() {
    const child = run(["login"], origin, null);
    const stderr = new Response(child.stderr).text();
    let text = "";
    for await (const chunk of child.stdout) {
      text += new TextDecoder().decode(chunk);
      const code = text.match(/Enter code: ([A-Z2-9]{8})\n/)?.[1];
      if (code) return { code, child, stderr };
    }
    throw new Error(`Unable to start device login. ${await stderr}`);
  }

  async function close() {
    try {
      await selectProfile(profile);
      await exec("logout", origin);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
  const models = () => capture(["models", "--account", "--json"], origin, null);
  return { exec, login, queue, models, selectProfile, profile, origin, close };
}
