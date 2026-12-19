export function deviceCode(input: string | string[] | undefined) {
  if (typeof input !== "string") return "";
  const code = input.replace(/[\s-]/g, "").toUpperCase();
  return /^[A-HJ-NP-Z2-9]{8}$/.test(code) ? code : "";
}
