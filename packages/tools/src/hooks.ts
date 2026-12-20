import type { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { fingerprint } from "@repo/contracts/operations";
import { filterSecrets, type Hook, hookConfig, hookName } from "@repo/policy";
import { requireScope } from "@repo/session";
import { workspaceIdentity } from "@repo/workspace";
import { runSandbox } from "@repo/workspace/sandbox";
import type { ReviewedAction } from "./action.ts";
import { requireProjectDirectory, visiblePath } from "./evidence.ts";
import { snapshot, type ToolWorkspace } from "./workspace.ts";

type Grant = Pick<Hook, "name" | "event"> & { digest: string };
const manifest = ".agents/hooks.json";

function definitions(workspace: ToolWorkspace) {
  if (!workspace.identity || workspaceIdentity(workspace.root) !== workspace.identity)
    throw new Error("Workspace changed.");
  if (!lstatSync(join(workspace.root, manifest), { throwIfNoEntry: false })) return [];
  try {
    requireProjectDirectory(workspace.root, ".agents");
    return hookConfig.parse(JSON.parse(snapshot(workspace, manifest).text)).hooks;
  } catch {
    throw new Error(
      "Invalid .agents/hooks.json. Each hook requires name, purpose, event, entry, files, timeoutMs and maxOutputBytes.",
    );
  }
}

export function hookGrants(db: Database) {
  requireScope(db, "project");
  return db.query<Grant, []>("SELECT name,event,digest FROM hook_grants ORDER BY name").all();
}

export function hookList(db: Database, workspace: ToolWorkspace) {
  const grants = hookGrants(db);
  const hooks = definitions(workspace);
  const lines = ["Project hooks · .agents/hooks.json · each run requires approval"];
  for (const hook of hooks) {
    const grant = grants.find((item) => item.name === hook.name);
    const status = grant ? "opted in · rechecked at execution" : "disabled";
    lines.push(`${hook.name} · ${hook.event} · ${status} · ${hook.purpose}`);
  }
  for (const grant of grants)
    if (!hooks.some((hook) => hook.name === grant.name))
      lines.push(`${grant.name} · missing · /hooks disable ${grant.name}`);
  if (lines.length === 1) lines.push("No hooks configured.");
  return lines.join("\n");
}

function load(workspace: ToolWorkspace, name: string) {
  const hook = definitions(workspace).find((item) => item.name === name);
  if (!hook) throw new Error("Hook unavailable. Check /hooks.");
  const files = [hook.entry, ...hook.files].map((path) => {
    if (!visiblePath(path)) throw new Error("Hook requested an excluded path.");
    requireProjectDirectory(workspace.root, dirname(path));
    const file = snapshot(workspace, path);
    if (filterSecrets(file.text) !== file.text)
      throw new Error("Hook input contains protected content.");
    return file;
  });
  const grant = fingerprint({ hook, entry: files[0]?.text });
  const digest = fingerprint({ grant, files });
  return { hook, files, grant, digest };
}

export function prepareHook(
  db: Database,
  workspace: ToolWorkspace,
  verb: "enable" | "disable" | "run",
  name: string,
  event: Hook["event"],
): ReviewedAction {
  if (!hookName.safeParse(name).success) throw new Error("Invalid hook name. Check /hooks.");
  const permission = () => hookGrants(db).find((item) => item.name === name);
  const before = permission();
  if (verb === "disable") {
    if (!before) throw new Error("Hook is already disabled.");
    return {
      tool: "hook",
      network: false,
      lines: [`Disable repository hook ${name}`],
      digest: fingerprint({ verb, before }),
      async run(_id, signal) {
        signal.throwIfAborted();
        if (
          !db.run("DELETE FROM hook_grants WHERE name=? AND digest=?", [name, before.digest])
            .changes
        )
          throw new Error("Hook permission changed.");
        return { status: "completed", text: `Hook disabled · ${name}` };
      },
    };
  }
  const { hook, files, grant, digest } = load(workspace, name);
  const enabled = () => {
    const current = permission();
    return current?.digest === grant && current.event === hook.event;
  };
  if (verb === "run" && (!enabled() || (event !== "manual" && event !== hook.event)))
    throw new Error(`Hook disabled or changed. Review /hooks enable ${name}.`);
  const { timeoutMs, maxOutputBytes } = hook;
  return {
    tool: "hook",
    network: false,
    digest: fingerprint({ verb, event, digest }),
    lines: [
      verb === "enable"
        ? "Opt in only. Each execution needs separate approval."
        : "Run once in isolated Docker on read-only copies of working tree files.",
      ...(event === "before-commit" ? ["Working tree files can differ from staged files."] : []),
      `${name} · ${hook.event} · ${hook.purpose}`,
      `bun ./${hook.entry} · ${timeoutMs} ms · ${maxOutputBytes} bytes`,
      ...files.map((file) => `${file.path} · ${fingerprint(file.text).slice(0, 12)}`),
    ],
    async run(_id, signal) {
      signal.throwIfAborted();
      if (load(workspace, name).digest !== digest)
        throw new Error("Hook inputs changed. Review again.");
      if (verb === "enable") {
        db.run(
          `INSERT INTO hook_grants(name,event,digest) VALUES(?,?,?)
        ON CONFLICT(name) DO UPDATE SET event=excluded.event,digest=excluded.digest`,
          [name, hook.event, grant],
        );
        return { status: "completed", text: `Hook enabled · ${name} · ${hook.event}` };
      }
      if (!enabled()) throw new Error("Hook permission changed.");
      const result = await runSandbox({
        command: "bun",
        args: [`./${hook.entry}`],
        files,
        signal,
        timeoutMs,
        maxOutputBytes,
      });
      const output = filterSecrets(
        stripVTControlCharacters(`${result.stdout}\n${result.stderr}`),
      ).trim();
      const status = result.kind === "completed" && result.exitCode === 0 ? "completed" : "failed";
      return {
        status,
        text: `Hook ${name} · ${result.kind} · exit ${result.exitCode ?? "unknown"}\nUntrusted output · ${JSON.stringify(output)}`,
      };
    },
  };
}
