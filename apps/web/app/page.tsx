import { Code } from "@repo/ui/code";
import Link from "next/link";
import { AccountLink } from "./_components/account-link";
import { TerminalDemo } from "./_components/terminal-demo";
import styles from "./page.module.css";

export default function Home() {
  return (
    <div className={styles.home}>
      <section className={styles.hero} aria-labelledby="intro">
        <div className={styles.intro}>
          <p className="eyebrow">Harness CLI</p>
          <h1 id="intro">
            An AI coding agent for your <span>terminal.</span>
          </h1>
          <p className={styles.lead}>
            Find the code behind a bug, plan a fix and review the exact diff
            before Harness writes to your project.
          </p>
          <div className="actions">
            <Link className="button" href="/install">
              Install Harness <span aria-hidden="true">→</span>
            </Link>
            <AccountLink />
          </div>
          <p className={styles.connect}>
            Already ran <Code>harness login</Code>?{" "}
            <Link href="/device">Verify a device</Link>
          </p>
        </div>
        <TerminalDemo />
      </section>

      <section
        id="models"
        className={styles.section}
        aria-labelledby="model-title"
      >
        <div>
          <p className="eyebrow">Models</p>
          <h2 id="model-title">Choose where prompts go.</h2>
          <p>
            Start with <Code>harness</Code> to explore files and review edits
            locally. Model calls are off until you choose a provider or model.
          </p>
        </div>
        <dl className={styles.rows}>
          <div>
            <dt>On your machine</dt>
            <dd>
              Run an OpenAI-compatible server on localhost. Use{" "}
              <Code>--provider local</Code> with its model ID and loopback URL.
            </dd>
          </div>
          <div>
            <dt>Your OpenAI key</dt>
            <dd>
              Send prompts directly to OpenAI with{" "}
              <Code>--provider direct</Code>. Run <Code>harness models</Code> to
              find OpenAI model IDs. Your key determines access.
            </dd>
          </div>
          <div>
            <dt>Harness account</dt>
            <dd>
              Sign in to use GPT-5 mini through Harness and Vercel AI Gateway
              with <Code>--provider managed</Code>. Check availability with{" "}
              <Code>harness models --account</Code>.
            </dd>
          </div>
        </dl>
      </section>

      <section
        id="privacy"
        className={styles.section}
        aria-labelledby="privacy-title"
      >
        <div>
          <p className="eyebrow">Privacy</p>
          <h2 id="privacy-title">Decide what leaves your project.</h2>
          <p>
            Conversation history stays on this machine by default. Sending a
            model request and saving a transcript to your account are separate
            actions.
          </p>
        </div>
        <dl className={styles.rows}>
          <div>
            <dt>When you ask a model</dt>
            <dd>
              The provider receives your prompt, including any code you paste.
              With <Code>--context</Code>, Harness can also send project
              instructions, filtered file excerpts, tool results and relevant
              conversation history. Inspect the sources with{" "}
              <Code>/context</Code>.
            </dd>
          </div>
          <div>
            <dt>When you share history</dt>
            <dd>
              In <Code>harness --account</Code>, use <Code>/share-history</Code>{" "}
              to select messages. Review the text, remove sensitive details and
              approve the copy before upload. Use <Code>/export</Code> for a
              local file.
            </dd>
          </div>
          <div>
            <dt>When you use a managed model</dt>
            <dd>
              Harness records request IDs, model, token counts and costs even
              with history sharing off. Deleting a shared transcript preserves
              usage records.
            </dd>
          </div>
        </dl>
      </section>

      <nav className={styles.links} aria-label="Account tools">
        <strong>Manage your account</strong>
        <Link href="/account/usage">Usage</Link>
        <Link href="/account/devices">Devices</Link>
        <Link href="/account/history">Shared history</Link>
      </nav>
    </div>
  );
}
