import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const executable = resolve(import.meta.dir, "../../cli/dist/harness");

export async function createTerminal(origin: string) {
  const home = await mkdtemp(join(tmpdir(), "harness-login-"));
  const profile = crypto.randomUUID();
  const settings = join(home, "harness", "settings.json");
  const selectProfile = (name: string) => Bun.write(settings, JSON.stringify({ profile: name }));
  await selectProfile(profile);

  function run(command: string, service: string) {
    return Bun.spawn([executable, command], {
      cwd: home,
      env: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
        XDG_CONFIG_HOME: home,
        HARNESS_URL: service,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
  }

  async function exec(command: string, service: string) {
    const child = run(command, service);
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exit, stdout, stderr };
  }

  async function login() {
    const child = run("login", origin);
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
  return { exec, login, selectProfile, profile, close };
}
