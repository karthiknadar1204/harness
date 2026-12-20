const redacted = "[REDACTED]";
const assignment =
  /(?:^|[^\w.-])[\w.-]*(?:password|passwd|passphrase|secrets?|token|authorization|cookie|credentials?|(?:api|secret|private|access|auth|signing)[_-]?key(?:[_-]?id)?|database[_-]?url|connection[_-]?string)["'`]?\s*[:=]\s*([^\n]*)/i;
const credential =
  /\b(?:Bearer|Basic)\s+\S+|:\/\/[^/\s@]+@|--(?:password|token|api-key|secret)\s+\S+/i;
const token =
  /\b(?:(?:AKIA|ASIA)[A-Z0-9]{16}|(?:gh[pousr]_|github_pat_|vck_|glpat-|xox[baprs]-|sk-|[sr]k_live_|AIza)[a-zA-Z0-9_-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/;

function closesQuote(line: string, quote: string) {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line.startsWith(quote, i)) return true;
  }
  return false;
}

export function filterSecrets(text: string) {
  let quote = "";
  let nextValue = false;
  let blockIndent: number | null = null;
  const clean = text.replace(
    /-----BEGIN [\w ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [\w ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/gi,
    (block) => redacted + block.replace(/[^\n]/g, ""),
  );
  return clean
    .split("\n")
    .map((line) => {
      if (!line.trim()) return line;
      if (quote) {
        if (closesQuote(line, quote)) quote = "";
        return redacted;
      }
      const indent = line.length - line.trimStart().length;
      if (blockIndent !== null && indent > blockIndent) {
        nextValue = false;
        return redacted;
      }
      blockIndent = null;
      const value = nextValue ? line.trimStart() : assignment.exec(line)?.[1];
      if (value === undefined) return token.test(line) || credential.test(line) ? redacted : line;
      nextValue = !value.trim();
      if (nextValue || /^[>|][+-]?\d?\s*$/.test(value)) blockIndent = indent;
      const first = value.charAt(0);
      const delimiter = value.startsWith(first.repeat(3)) ? first.repeat(3) : first;
      if (/^['"`]$/.test(first) && !closesQuote(value.slice(delimiter.length), delimiter))
        quote = delimiter;
      return redacted;
    })
    .join("\n");
}
