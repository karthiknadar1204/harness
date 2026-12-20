"use client";

import { useEffect, useState } from "react";
import styles from "./terminal-demo.module.css";

const steps = [
  {
    label: "Find",
    title: "Find the subtotal calculation and its caller.",
    output: (
      <>
        <b>› /search --symbol subtotal</b>
        {
          "cart.js:1:14  definition subtotal\nreceipt.js:2:22  call subtotal\nreceipt.js:1:10  reference subtotal"
        }
        <b>› /read cart.js</b>
        {
          "Untrusted file content\n│ export const subtotal = (price, qty) => price + qty"
        }
      </>
    ),
  },
  {
    label: "Review",
    title: "Review the change before approving it.",
    output: (
      <>
        <b>› /mode code</b>
        Mode set to Code.
        <b>{'› /edit cart.js "price + qty" "price * qty"'}</b>
        {"Review action\n"}
        <span className={styles.removed}>
          -export const subtotal = (price, qty) =&gt; price + qty
        </span>
        <span className={styles.added}>
          +export const subtotal = (price, qty) =&gt; price * qty
        </span>
        {"y Approve once · patch  n/Esc Deny"}
      </>
    ),
  },
  {
    label: "Result",
    title: "Check the applied diff after approving once.",
    output: (
      <>
        <b>› y</b>
        {"Applied · Turn eb3932b6-6072-46c0-bcaa-f27b6176980a · 1 file."}
        <b>› /diff</b>
        {'Applied  "cart.js"\n@@ -1,1 +1,1 @@\n'}
        <span className={styles.removed}>
          -export const subtotal = (price, qty) =&gt; price + qty
        </span>
        <span className={styles.added}>
          +export const subtotal = (price, qty) =&gt; price * qty
        </span>
      </>
    ),
  },
] as const;

export function TerminalDemo() {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const step = steps[index];

  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      setIndex(index + 1);
      if (index + 1 === steps.length - 1) setPlaying(false);
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [index, playing]);

  return (
    <figure className={styles.terminal}>
      <figcaption>
        <span>
          <span aria-hidden="true">›_</span> shop / feature/cart
        </span>
        <span>Recorded CLI demo</span>
      </figcaption>
      <div className={styles.screen} aria-live="polite" aria-atomic="true">
        <h2>{step?.title}</h2>
        <pre>
          <code>{step?.output}</code>
        </pre>
      </div>
      <div className={styles.controls} role="group" aria-label="CLI demo">
        {steps.map(({ label }, number) => (
          <button
            type="button"
            key={label}
            aria-pressed={number === index}
            onClick={() => {
              setPlaying(false);
              setIndex(number);
            }}
          >
            {label}
          </button>
        ))}
        <button
          className={styles.play}
          type="button"
          onClick={() => {
            if (!playing) setIndex(0);
            setPlaying(!playing);
          }}
        >
          <span aria-hidden="true">{playing ? "Ⅱ" : "▶"}</span>
          {playing ? "Pause" : "Replay"}
        </button>
      </div>
    </figure>
  );
}
