import { cliClientId } from "@repo/contracts/account";
import Link from "next/link";
import { useState, useTransition } from "react";
import { authClient } from "../../lib/auth-client";
import { deviceCode } from "../../lib/device-code";
import styles from "../_components/account.module.css";

type Stage =
  | { kind: "entry"; error: string }
  | { kind: "review"; userCode: string }
  | { kind: "approved" }
  | { kind: "denied" };

function issue({ status, error }: { status: number; error?: string }) {
  if (status === 429) return "Too many attempts. Wait before trying again.";
  if (status === 401)
    return "Your session expired. Reload this page to sign in.";
  if (status === 403) return "This request belongs to another account.";
  if (status >= 500)
    return "The account service is unavailable. Please try again.";
  if (error === "expired_token")
    return "Code expired. Run harness login again.";
  return "Invalid or used code. Check the code or run harness login again.";
}

export function DeviceForm({ initialCode }: { initialCode: string }) {
  const [input, setInput] = useState(initialCode);
  const [stage, setStage] = useState<Stage>({ kind: "entry", error: "" });
  const [busy, start] = useTransition();

  function fail(error: string) {
    setStage({ kind: "entry", error });
  }

  function review() {
    const userCode = deviceCode(input);
    if (!userCode)
      return fail("Enter the eight-character code from your terminal.");
    start(async () => {
      try {
        const { data, error } = await authClient.device({
          query: { user_code: userCode },
          fetchOptions: { cache: "no-store" },
        });
        if (error) return fail(issue(error));
        if (data?.status !== "pending")
          return fail("This request has already been processed.");
        if (data.client_id !== cliClientId || data.user_code !== userCode) {
          return fail(
            "This code is unavailable for this account. Check your sign-in and try again.",
          );
        }
        setStage({ kind: "review", userCode });
      } catch {
        fail("Could not check the code. Please try again.");
      }
    });
  }

  function decide(decision: "approved" | "denied") {
    if (stage.kind !== "review") return;
    const { userCode } = stage;
    start(async () => {
      try {
        const { data, error } =
          decision === "approved"
            ? await authClient.device.approve({ userCode })
            : await authClient.device.deny({ userCode });
        if (error) return fail(issue(error));
        if (!data?.success)
          return fail("Could not confirm the result. Check your terminal.");
        setStage({ kind: decision });
      } catch {
        fail("Could not confirm the result. Check your terminal.");
      }
    });
  }

  if (stage.kind === "entry") {
    return (
      <>
        <h1>Verify a device</h1>
        <p>
          Enter the code shown by <code>harness login</code> on your own device.
        </p>
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            review();
          }}
        >
          <label htmlFor="device-code">Device code</label>
          <input
            id="device-code"
            value={input}
            disabled={busy}
            autoComplete="one-time-code"
            spellCheck={false}
            autoCapitalize="characters"
            onChange={(event) => setInput(event.target.value)}
            aria-invalid={Boolean(stage.error)}
            aria-describedby={stage.error ? "device-error" : undefined}
          />
          {stage.error && (
            <p id="device-error" role="alert">
              {stage.error}
            </p>
          )}
          <button disabled={busy}>{busy ? "Checking…" : "Review code"}</button>
        </form>
      </>
    );
  }

  if (stage.kind === "review") {
    return (
      <>
        <h1>Confirm your device</h1>
        <code className={styles.code}>{stage.userCode}</code>
        <p>
          Approve only if you started this Harness CLI sign-in and the code
          matches your terminal. Approval gives that device access to your
          Harness account.
        </p>
        <div className={styles.decision}>
          <button onClick={() => decide("approved")} disabled={busy}>
            Approve
          </button>
          <button
            onClick={() => decide("denied")}
            disabled={busy}
            className="secondary"
          >
            Deny
          </button>
        </div>
      </>
    );
  }

  const approved = stage.kind === "approved";
  return (
    <>
      <h1 aria-live="polite">
        {approved ? "Device approved" : "Request denied"}
      </h1>
      <p>
        {approved
          ? "Return to your terminal to finish signing in."
          : "The device did not receive access. Run harness login to start again."}
      </p>
      <Link className="button secondary" href="/">
        Return home
      </Link>
    </>
  );
}
