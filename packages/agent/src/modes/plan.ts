const sections = ["changes", "dependencies", "risks", "checks"];

export function requirePlan(answer: string) {
  const remaining = new Set(sections);
  let section: string | undefined;
  for (const line of answer.split("\n")) {
    const heading = /^#{1,6}\s+(.+)$/.exec(line.trim())?.[1];
    if (heading) {
      section = heading.replaceAll("**", "").toLowerCase().trim();
      continue;
    }
    if (section && line.trim()) remaining.delete(section);
  }
  if (remaining.size) throw new Error("The proposed plan is missing required sections.");
}
