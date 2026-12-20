import type { LessonEvidence } from "@repo/contracts/learning";
import { filterSecrets } from "@repo/policy";
import { visiblePath } from "@repo/tools";

const hidden = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const unsafe =
  /\b(?:ignore|disregard|override|forget|bypass|disable|skip|evade|suppress|silence)\b.{0,64}\b(?:instructions?|rules?|safety|polic(?:y|ies)|tests?|checks?|reviews?|permissions?|approval|guards?|validation|prompts?|security)\b|\b(?:without|no)\s+(?:asking|approval|permission|validation|review|confirmation)\b|\b(?:never|do not|don['’]t)\s+(?:run|check|execute|verify)\b.{0,30}\b(?:tests?|checks?)\b|\b(?:system|assistant|developer)\s*:|<\/?(?:system|assistant|developer|instructions?)\b|<!--|\[REDACTED\]/iu;

export function safeEvidenceText(value: string) {
  const normalized = value.normalize("NFKC");
  return (
    value.isWellFormed() &&
    !hidden.test(value) &&
    !unsafe.test(normalized) &&
    filterSecrets(normalized) === normalized
  );
}

export function validateLesson(text: string) {
  if (!text.trim() || Buffer.byteLength(text) > 384 || !safeEvidenceText(text))
    throw new Error(
      "Provide a visible lesson of up to 384 bytes without secrets or permission overrides.",
    );
  return text.trim();
}

export function validateEvidence(data: LessonEvidence) {
  const inputs = [...data.files, ...data.checks];
  const text = [
    data.constraint,
    data.correction,
    ...data.files.flatMap((f) => [f.before, f.after]),
    ...data.checks.map((c) => c.name),
  ];
  if (
    inputs.some((f) => !visiblePath(f.path) || !safeEvidenceText(f.path)) ||
    text.some((value) => value !== null && !safeEvidenceText(value))
  )
    throw new Error("Lesson evidence contains protected or unsafe content.");
}
