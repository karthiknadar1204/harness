"use client";

import type { Account } from "@repo/contracts/account";
import Link from "next/link";
import { useEffect, useState, useTransition } from "react";
import { authClient, currentAccount } from "../../lib/auth-client";
import { DeviceForm } from "../device/device-form";
import styles from "./account.module.css";

type Destination =
  | { kind: "login"; failed: boolean }
  | { kind: "device"; initialCode: string; failed: boolean };

type Identity =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "ready"; account: Account | null };

function useIdentity() {
  const [identity, setIdentity] = useState<Identity>({ kind: "loading" });

  useEffect(() => {
    let request: AbortController;
    async function refresh() {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      try {
        const account = await currentAccount(controller.signal);
        if (!controller.signal.aborted) setIdentity({ kind: "ready", account });
      } catch {
        if (!controller.signal.aborted) setIdentity({ kind: "unavailable" });
      }
    }
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      request.abort();
      window.removeEventListener("focus", refresh);
    };
  }, []);

  return identity;
}

function signInTarget(destination: Destination) {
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
  return (
    <section className={styles.panel}>
      <p className="eyebrow">{isDevice ? "Harness CLI" : "Harness account"}</p>
      {!account ? (
        <>
          <h1>Sign in to Harness</h1>
          <p>
            {isDevice
              ? "Sign in to review the code from your terminal. You’ll confirm the device separately."
              : "Use your GitHub account to sign in and manage your terminal connection."}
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
            </>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
