"use client";

import { useState } from "react";
import { Code } from "./code";

type Props = {
  label: string;
  command: string;
  className?: string;
};

export function CommandBlock({ label, command, className }: Props) {
  const [result, setResult] = useState("");

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setResult("Copied");
    } catch {
      setResult("Select the text below to copy manually.");
    }
  }

  return (
    <div className={className}>
      <div>
        <span>{label}</span>
        <button type="button" aria-label={`Copy ${label}`} onClick={copy}>
          Copy
        </button>
      </div>
      <span role="status">{result}</span>
      <pre>
        <Code>{command}</Code>
      </pre>
    </div>
  );
}
