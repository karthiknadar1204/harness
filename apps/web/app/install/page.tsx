import { Code } from "@repo/ui/code";
import Link from "next/link";
import styles from "./install.module.css";
import { Platform } from "./platform";

export const metadata = { title: "Install Harness" };

export default function Install() {
  return (
    <div className={styles.install}>
      <p className="eyebrow">Get started</p>
      <h1>Install Harness</h1>
      <p className={styles.intro}>
        Build the CLI from source with Git,{" "}
        <a href="https://bun.sh/">Bun 1.3.3</a> and{" "}
        <a href="https://nodejs.org/en/download">Node.js 24 or later</a>. You
        can explore files and edit locally without an account.
      </p>

      <section aria-labelledby="setup">
        <h2 id="setup">1. Build and check the CLI</h2>
        <p>
          Start in a directory without a <Code>harness</Code> folder. These
          commands install or replace the executable at{" "}
          <Code>~/.local/bin/harness</Code>.
        </p>
        <Platform />
        <p>
          For future sessions, add{" "}
          <Code>export PATH="$HOME/.local/bin:$PATH"</Code> to your shell
          profile. Check the output of <Code>harness doctor</Code> for optional
          features such as Docker sandbox support.
        </p>
      </section>

      <section aria-labelledby="project">
        <h2 id="project">2. Open your project</h2>
        <p>
          Change to your project directory, run <Code>harness</Code> and confirm
          the displayed path. Try <Code>/status</Code> or <Code>/help</Code>.
          Type <Code>/exit</Code> to return to your shell.
        </p>
        <Link href="/#models">Choose a model provider →</Link>
      </section>

      <section aria-labelledby="connect">
        <h2 id="connect">3. Connect an account (optional)</h2>
        <p>
          For hosted models or shared history, set <Code>HARNESS_URL</Code> to
          the origin of your Harness site. The CLI defaults to{" "}
          <Code>http://localhost:3000</Code>. Run <Code>harness login</Code> and
          open the verification link it prints.
        </p>
        <p>
          Start <Code>harness --account</Code> to work with that account.
          History stays local until you approve selected messages.
        </p>
        <div className="actions">
          <Link className="button" href="/device">
            Verify a device
          </Link>
          <Link className="button secondary" href="/#privacy">
            Review privacy choices
          </Link>
        </div>
      </section>
    </div>
  );
}
