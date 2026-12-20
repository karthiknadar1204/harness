import { lstatSync } from "node:fs";
import { join } from "node:path";
import { checkDirectory, checkFile, filterSecrets } from "@repo/policy";
import type { ToolWorkspace } from "@repo/tools";
import { listWorkspaceDirectory, readWorkspaceFile, workspaceIdentity } from "@repo/workspace";
import type { Item } from "./budget.ts";

const directory = ".agents/skills";
const valid = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const skillRequest = /^\/skill +([a-z0-9][a-z0-9-]{0,63}) +([^\s][^\r\n]*)$/;
export type SelectedSkill = { name: string; instructions: string; version: string };

function readSkill({ root, protectedRoots, identity }: ToolWorkspace, name: string) {
  if (!valid.test(name) || !identity || workspaceIdentity(root) !== identity) return null;
  const path = `${directory}/${name}/SKILL.md`;
  try {
    const rules = checkFile(root, path, protectedRoots);
    const { text, version } = readWorkspaceFile(root, path, 65536);
    if (rules !== checkFile(root, path, protectedRoots)) return null;
    for (const folder of [".agents", directory, `${directory}/${name}`]) {
      if (lstatSync(join(root, folder, ".git"), { throwIfNoEntry: false })) return null;
    }
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text.slice(0, 4096));
    if (!header?.[1]) return null;
    const data: unknown = Bun.YAML.parse(header[1]);
    if (
      !data ||
      typeof data !== "object" ||
      !("name" in data) ||
      data.name !== name ||
      !("description" in data) ||
      typeof data.description !== "string" ||
      ("user-invocable" in data && data["user-invocable"] === false)
    )
      return null;
    const description = filterSecrets(data.description).replace(/\s+/gu, " ").trim();
    if (
      !description ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(description) ||
      Buffer.byteLength(description) > 1024
    )
      return null;
    return { name, description, version, body: text.slice(header[0].length).trim() };
  } catch {
    return null;
  }
}

export function skillDescription(workspace: ToolWorkspace, name: string): Item | null {
  const skill = readSkill(workspace, name);
  return skill
    ? {
        source: `skill ${name}`,
        role: "user",
        content: JSON.stringify({ skill: name, description: skill.description }),
      }
    : null;
}

export function selectSkill(workspace: ToolWorkspace, name: string): SelectedSkill | null {
  const skill = readSkill(workspace, name);
  if (!skill?.body) return null;
  const body = filterSecrets(skill.body).replace(/\r\n/g, "\n");
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(body.replace(/[\n\t]/g, ""))) return null;
  const bytes = Buffer.from(body);
  const instructions =
    bytes.length <= 4096
      ? body
      : `${new TextDecoder().decode(bytes.subarray(0, 4064), { stream: true })}\n[Excerpt truncated]`;
  return { name, instructions, version: skill.version };
}

export function skillList(workspace: ToolWorkspace, query: string) {
  const { root, protectedRoots } = workspace;
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.some((term) => !valid.test(term)))
    throw new Error("Use /skills with a skill name or part of a name.");
  const lines = [
    "Project skills · /skill <name> to inspect · /skill <name> <question> with --context",
  ];
  if (!lstatSync(join(root, directory), { throwIfNoEntry: false }))
    return "No project skills in .agents/skills.";
  const before = checkDirectory(root, directory, protectedRoots);
  const { entries, truncated } = listWorkspaceDirectory(root, directory, 4096);
  if (before !== checkDirectory(root, directory, protectedRoots))
    throw new Error("Skills directory changed.");
  const matches = entries.filter(
    (entry) =>
      entry.directory && valid.test(entry.name) && terms.every((term) => entry.name.includes(term)),
  );
  for (const entry of matches.slice(0, 48)) {
    const skill = readSkill(workspace, entry.name);
    if (skill) lines.push(`${entry.name} · ${skill.description.slice(0, 220).toWellFormed()}`);
    if (lines.length === 13) break;
  }
  if (lines.length === 1) lines.push("No matching skills.");
  if (truncated || matches.length > 12)
    lines.push("Narrow the results with /skills <name fragment>.");
  return lines.join("\n");
}
