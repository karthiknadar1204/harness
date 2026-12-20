import { z } from "zod";
import { oid } from "./publish/checkout.ts";
import { github } from "./publish/remote.ts";

const pull = z.object({
  number: z.int().positive(),
  state: z.enum(["open", "closed"]),
  head: z.object({ ref: z.string(), sha: oid, repo: z.object({ full_name: z.string() }) }),
  base: z.object({ ref: z.string(), sha: oid, repo: z.object({ full_name: z.string() }) }),
});

type Target = { repo: string; branch: string; base: string; head: string };

export async function findPull(target: Target, signal: AbortSignal) {
  const { repo, branch, base, head } = target;
  const [owner] = repo.split("/");
  const rows = z
    .array(pull)
    .parse(
      JSON.parse(
        await github(
          [
            `repos/${repo}/pulls`,
            "--method",
            "GET",
            "-f",
            "state=all",
            "-f",
            `head=${owner}:${branch}`,
            "-f",
            `base=${base}`,
            "-f",
            "per_page=100",
          ],
          signal,
        ),
      ),
    );
  for (const row of rows) {
    if (
      row.head.repo.full_name.toLowerCase() !== repo.toLowerCase() ||
      row.base.repo.full_name.toLowerCase() !== repo.toLowerCase() ||
      row.head.ref !== branch ||
      row.base.ref !== base
    )
      throw new Error("Pull request identity changed.");
    if (row.head.sha === head)
      return `https://github.com/${repo}/pull/${row.number} (${row.state})`;
    if (row.state === "open")
      throw new Error("A pull request already exists for this branch at another revision.");
  }
  if (rows.length >= 100) throw new Error("Too many pull requests to verify this branch.");
  return null;
}

export async function createPull(target: Target, title: string, signal: AbortSignal) {
  const { repo, branch, base } = target;
  await github(
    [
      `repos/${repo}/pulls`,
      "--method",
      "POST",
      "-f",
      `head=${branch}`,
      "-f",
      `base=${base}`,
      "-f",
      `title=${title}`,
    ],
    signal,
  );
}
