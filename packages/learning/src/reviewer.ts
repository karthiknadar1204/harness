import type { LessonEvidence } from "@repo/contracts/learning";
import { fingerprint } from "@repo/contracts/operations";
import { validateLesson } from "@repo/memory";

function describe({ before, after }: LessonEvidence["files"][number]) {
  if (!before) return `The verified change added “${after}”.`;
  if (!after) return `The verified change removed “${before}”.`;
  return `The verified change replaced “${before}” with “${after}”.`;
}

export function review(evidence: LessonEvidence) {
  const [file] = evidence.files;
  const [check] = evidence.checks;
  if (!file || !check) return null;
  const files = evidence.files.map(({ path }) => path).sort();
  const topic = fingerprint({ files, check: check.path, name: check.name });
  const subject = files.join(", ");
  const finding = `For ${subject}, check “${check.name}” in ${check.path}.`;
  const details =
    evidence.files.length === 1
      ? describe(file)
      : "The check passed after these files changed together.";
  const text = [finding, details].join(" ");
  try {
    return { topic, text: validateLesson(text) };
  } catch {
    return null;
  }
}
