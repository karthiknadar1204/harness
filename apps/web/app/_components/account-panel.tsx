"use client";

import Link from "next/link";
import { type ReactNode, useState, useTransition } from "react";
import { authClient } from "../../lib/auth-client";
import { useIdentity } from "../../lib/use-identity";
import { AccountId } from "../account/_components/account-data";
import {
  AccountFrame,
  type AccountSection,
} from "../account/_components/account-frame";
import { DeviceForm } from "../device/device-form";
import styles from "./account.module.css";

type Destination =
  | { kind: "login"; failed: boolean }
  | { kind: "device"; initialCode: string; failed: boolean }
  | {
      kind: "account";
      section: AccountSection;
      historyId?: string;
      children: ReactNode;
      failed: boolean;
    };

function signInTarget(destination: Destination) {
  if (
    destination.kind === "account" &&
    destination.section === "history" &&
    destination.historyId
  )
    return `/account/history/${encodeURIComponent(destination.historyId)}`;
  if (destination.kind === "account") return `/account/${destination.section}`;
  if (destination.kind === "login") return "/login";
  if (!destination.initialCode) return "/device";
  return `/device?user_code=${destination.initialCode}`;
}

export function AccountPanel(destination: Destination) {
  const identity = useIdentity();
  const [busy, start] = useTransition();
  const [error, setError] = useState(
    destination.failed
      ? "GitHub sign-in did not finish. Please try again."
      : "",
  );

  function signIn() {
    start(async () => {
      setError("");
      try {
        const target = signInTarget(destination);
        const { data } = await authClient.signIn.social({
          provider: "github",
          callbackURL: target,
          errorCallbackURL: target,
        });
        if (data?.redirect) return;
      } catch {
        setError("Could not reach the account service. Please try again.");
        return;
      }
      setError("Could not start GitHub sign-in. Please try again.");
    });
  }

  function signOut() {
    start(async () => {
      try {
        const { error } = await authClient.signOut();
        if (!error) return window.location.reload();
      } catch {
        setError("Could not reach the account service. Please try again.");
        return;
      }
      setError("Sign-out failed. Please try again.");
    });
  }

  if (identity.kind === "loading")
    return <p role="status">Checking your account…</p>;
  if (identity.kind === "unavailable") {
    return (
      <section className={styles.panel}>
        <h1>Account unavailable</h1>
        <p role="alert">Could not connect to the account service.</p>
        <button onClick={() => window.location.reload()}>Try again</button>
      </section>
    );
  }

  const { account } = identity;
  const isDevice = destination.kind === "device";
  if (account && destination.kind === "account") {
    return (
      <AccountFrame
        key={account.id}
        section={destination.section}
        email={account.email}
        busy={busy}
        signOut={signOut}
      >
        {error && <p role="alert">{error}</p>}
        <AccountId value={account.id}>{destination.children}</AccountId>
      </AccountFrame>
    );
  }
  return (
    <section className={styles.panel}>
      <p className="eyebrow">{isDevice ? "Harness CLI" : "Harness account"}</p>
      {!account ? (
        <>
          <h1>Sign in to Harness</h1>
          <p>
            {isDevice
              ? "Sign in to review the code from your terminal. You’ll confirm the device separately."
              : "Sign in with GitHub to view usage, read shared conversations and manage connected devices."}
          </p>
          <button onClick={signIn} disabled={busy}>
            {busy ? "Connecting…" : "Continue with GitHub"}
          </button>
        </>
      ) : (
        <>
          <div className={styles.identity}>
            <span>{account.email}</span>
            <button onClick={signOut} disabled={busy}>
              Sign out
            </button>
          </div>
          {isDevice ? (
            <DeviceForm
              key={`${account.id}/${destination.initialCode}`}
              initialCode={destination.initialCode}
            />
          ) : (
            <>
              <h1>Signed in</h1>
              <p>
                Run <code>harness login</code> in your terminal to get a device
                code.
              </p>
              <Link className="button" href="/device">
                Verify a device
              </Link>
              <Link className="button secondary" href="/account/usage">
                View account usage
              </Link>
            </>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
