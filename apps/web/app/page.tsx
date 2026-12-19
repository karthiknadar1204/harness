import Link from "next/link";
import styles from "./page.module.css";

export default function Home() {
  return (
    <div className={styles.home}>
      <section className={styles.intro}>
        <p className="eyebrow">Harness CLI</p>
        <h1>Connect your terminal.</h1>
        <p className={styles.lead}>
          Run <code>harness login</code> in your terminal, then verify the code
          here to connect your Harness account.
        </p>
        <div className="actions">
          <Link className="button" href="/device">
            Verify a device <span aria-hidden="true">→</span>
          </Link>
          <Link className="button secondary" href="/login">
            Sign in
          </Link>
        </div>
      </section>
      <section className={styles.terminal} aria-label="Run from source">
        <div className={styles.toolbar}>
          <span aria-hidden="true">&gt;_</span>
          Run from source
        </div>
        <div className={styles.commands}>
          <code>bun install --frozen-lockfile</code>
          <code>bun run build</code>
          <code>apps/cli/dist/harness login</code>
        </div>
        <p>
          Run these commands in the Harness repository with Bun installed and
          the local account service running.
        </p>
      </section>
    </div>
  );
}
