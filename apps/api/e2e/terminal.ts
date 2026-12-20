import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { commandEventsSchema } from "@repo/contracts/events";
import { fingerprint } from "@repo/contracts/operations";

const executable =
  process.env.HARNESS_E2E_CLI ?? resolve(import.meta.dir, "../../cli/dist/harness");

export type Terminal = Awaited<ReturnType<typeof createTerminal>>;

export function events({ exit, stdout }: Awaited<ReturnType<Terminal["execProject"]>>) {
  const lines = stdout
    .trimEnd()
    .split("\n")
    .map((line): unknown => JSON.parse(line));
  const [, output, finish] = commandEventsSchema.parse(lines);
  expect(exit).toBe(finish.exitCode);
  return { output, outcome: finish.outcome };
}

export async function createTerminal(origin: string) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "harness-login-")));
  const project = join(home, "project");
  await mkdir(project);
  const profile = crypto.randomUUID();
  const settings = join(home, "harness", "settings.json");
  const selectProfile = (name: string) => Bun.write(settings, JSON.stringify({ profile: name }));
  const setProfileModel = (model: string) =>
    Bun.write(settings, JSON.stringify({ profile, profiles: { [profile]: { model } } }));
  await selectProfile(profile);

  function launch(args: string[], service: string, input: string | null) {
    return Bun.spawn(args, {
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
      timeout: args.includes("--context") ? 135_000 : 30_000,
    });
  }

  function run(args: string[], service: string, input: string | null) {
    return launch([executable, ...args], service, input);
  }

  function capture(args: string[], service: string, input: string | null) {
    return collect(run(args, service, input));
  }

  type Step = { send: string } | { expect: string; timeout?: number } | { review: "share-history" };

  function shell(args: string[], steps: Step[]) {
    const driver = resolve(import.meta.dir, "../../cli/test/terminal/pty-driver.py");
    return collect(
      launch(
        ["python3", "-I", "-X", "utf8", driver, executable, ...args],
        origin,
        JSON.stringify([{ expect: "Trust this directory" }, { send: "yes\r" }, ...steps]),
      ),
    );
  }

  function interactive(args: string[], steps: Step[]) {
    return shell(["--account", ...args], steps);
  }

  function interact(actions: Step[]) {
    return interactive(
      [],
      [{ expect: "/help" }, ...actions, { send: "/exit\r" }, { expect: "Goodbye." }],
    );
  }

  async function collect(child: ReturnType<typeof run>) {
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

  function execProject(scope: "account" | "local", requestId: string, input: string) {
    const args = ["exec", "--json", "--trust-root", project, "--request-id", requestId];
    if (scope === "account") args.push("--account");
    return capture([...args, input], origin, null);
  }

  function queue(
    scope: "account" | "local",
    requestId: string,
    input: string,
    model: string | null,
  ) {
    const args = ["queue", "--trust-root", project, "--request-id", requestId];
    if (scope === "account") args.push("--account");
    if (model) args.push("--model", model);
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
  const getPreference = () => capture(["models", "get", "--account", "--json"], origin, null);
  const change = (model: string, key: string) => [
    "models",
    "set",
    model,
    "--account",
    "--request-id",
    key,
    "--json",
  ];
  const setPreference = (model: string, key: string) => capture(change(model, key), origin, null);
  const startPreferenceChange = (model: string, key: string) =>
    run(change(model, key), origin, null);

  function preferenceStatus(userId: string, key: string) {
    const digest = fingerprint({ kind: "account", profile, account: { origin, userId } });
    const path = join(home, "state", "harness", "journals", `${digest}.sqlite`);
    using db = new Database(path, { readonly: true });
    return db
      .query<{ status: string }, [string]>(
        "SELECT status FROM operations WHERE kind = 'model-preference' AND request_key = ?",
      )
      .get(key)?.status;
  }

  return {
    capture,
    interact,
    interactive,
    shell,
    exports: join(home, "state", "harness", "exports"),
    project,
    exec,
    execProject,
    login,
    queue,
    models,
    selectProfile,
    setProfileModel,
    profile,
    origin,
    close,
    getPreference,
    setPreference,
    startPreferenceChange,
    preferenceStatus,
  };
}
