import { lessonEvidenceSchema } from "@repo/contracts/learning";
import { validateEvidence } from "@repo/memory";

export function validatePacket(value: unknown) {
  const parsed = lessonEvidenceSchema.safeParse(value);
  if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data)) > 8192) return null;
  const { files, checks } = parsed.data;
  const paths = new Set(files.map((f) => f.path));
  if (paths.size !== files.length || files.some((file) => file.before === file.after)) return null;
  if (
    checks.some((check) => paths.has(check.path)) ||
    new Set(checks.map((c) => JSON.stringify([c.path, c.name]))).size !== checks.length
  )
    return null;
  try {
    validateEvidence(parsed.data);
    return parsed.data;
  } catch {
    return null;
  }
}
