import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { bundledCatalogue } from "@repo/models/catalogue";
import { journalVersion } from "@repo/session";
import { sandboxAvailable } from "@repo/workspace/sandbox";
import { version } from "../../package.json";
import { stateDirectory } from "../settings.ts";

function accessible(path: string, mask: number) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return "creatable";
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & mask) !== 0)
    return "unavailable";
  accessSync(path, constants.W_OK | constants.X_OK);
  return "ready";
}

function stateStatus() {
  try {
    const path = stateDirectory();
    const state = accessible(path, 0o022);
    if (state === "unavailable") return state;
    if (state === "creatable") {
      let parent = dirname(path);
      while (!lstatSync(parent, { throwIfNoEntry: false })) {
        const next = dirname(parent);
        if (next === parent) return "unavailable";
        parent = next;
      }
      if (!statSync(parent).isDirectory()) return "unavailable";
      accessSync(parent, constants.W_OK | constants.X_OK);
      return state;
    }
    for (const directory of ["journals", "worktrees"]) {
      if (accessible(join(path, directory), 0o077) === "unavailable") return "unavailable";
    }
    return state;
  } catch {
    return "unavailable";
  }
}

async function credentialStore() {
  if (process.platform === "linux") {
    const address = process.env.DBUS_SESSION_BUS_ADDRESS;
    if (!address || !/^unix:(path|abstract)=[^;,]+(,guid=[a-f\d]+)?$/.test(address)) return false;
  }
  try {
    const probe = { service: "harness-doctor", name: crypto.randomUUID() };
    return (await Bun.secrets.get(probe)) === null;
  } catch {
    return false;
  }
}

function offlineModels() {
  try {
    return bundledCatalogue().models.length;
  } catch {
    return 0;
  }
}

async function inspect() {
  const [credentials, sandbox] = await Promise.all([credentialStore(), sandboxAvailable()]);
  const state = stateStatus();
  const catalogue = offlineModels();
  const offline: string[] = [];
  if (catalogue) offline.push("Bundled model list with harness models");
  if (state !== "unavailable" && catalogue) {
    offline.push(
      "Local history, file edits and queue",
      "Local inference with a running loopback provider",
    );
    if (sandbox) offline.push("Isolated commands using the cached Docker image");
  }
  return {
    version,
    journalVersion,
    platform: process.platform,
    arch: process.arch,
    terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    git: Boolean(Bun.which("git")),
    sandbox,
    credentials,
    state,
    catalogue,
    offline,
  };
}

function report(result: Awaited<ReturnType<typeof inspect>>) {
  return [
    `Harness ${version} · ${result.platform} ${result.arch}`,
    `Terminal          ${result.terminal ? "interactive" : "non-interactive · use harness exec"}`,
    `Git executable    ${result.git ? "found" : "missing · install Git for repository commands"}`,
    `Credential store  ${result.credentials ? "reachable" : "unavailable · check the OS keyring for login"}`,
    `Docker sandbox    ${result.sandbox ? "local image found" : "unavailable · check local Docker and the pinned image"}`,
    `State directory   ${result.state === "unavailable" ? "unavailable · check ownership and permissions" : result.state}`,
    `Journal schema    ${journalVersion} supported`,
    `Bundled models    ${result.catalogue || "unavailable · reinstall Harness"}`,
    "",
    "Offline",
    ...result.offline.map((feature) => `  ${feature}`),
    "Login, catalogue refresh and hosted inference require network access.",
  ].join("\n");
}

export async function doctor(json: boolean) {
  const result = await inspect();
  process.stdout.write(`${json ? JSON.stringify(result) : report(result)}\n`);
  return result.state === "unavailable" || result.catalogue === 0 ? 1 : 0;
}
