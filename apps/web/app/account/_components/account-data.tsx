"use client";

import { createContext, useContext, useEffect, useState } from "react";
import styles from "../account.module.css";

export const AccountId = createContext<string | null>(null);

export function useAccountId() {
  const id = useContext(AccountId);
  if (!id) throw new Error("Account data requires a signed-in user.");
  return id;
}

type State<T> =
  | { status: "pending" }
  | { status: "error" | "expired" | "missing" }
  | { status: "ready"; data: T };

type ResponseState<T> = { url: string; revision: number; result: State<T> };

export function useAccountData<T>(
  url: string,
  schema: { parse(value: unknown): T },
) {
  const accountId = useAccountId();
  const [revision, setRevision] = useState(0);
  const [response, setResponse] = useState<ResponseState<T> | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    async function load(): Promise<State<T>> {
      const result = await fetch(url, {
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { "X-Harness-Account": accountId },
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(20_000),
        ]),
      });
      if (result.status === 401 || result.status === 403)
        return { status: "expired" };
      if (result.status === 404) return { status: "missing" };
      if (!result.ok) return { status: "error" };
      return { status: "ready", data: schema.parse(await result.json()) };
    }
    function done(result: State<T>) {
      if (!controller.signal.aborted) setResponse({ url, revision, result });
    }
    void load().then(done, () => done({ status: "error" }));
    return () => controller.abort();
  }, [accountId, revision, schema, url]);

  const state: State<T> =
    response?.url === url && response.revision === revision
      ? response.result
      : { status: "pending" };
  return { state, refresh: () => setRevision((value) => value + 1) };
}

export function DataStatus({
  status,
  refresh,
}: {
  status: "pending" | "error" | "expired" | "missing";
  refresh: () => void;
}) {
  if (status === "pending") return <p role="status">Loading account data…</p>;
  const expired = status === "expired";
  return (
    <div className={styles.notice}>
      <p role="alert">
        {expired
          ? "Your session has expired. Sign in again."
          : "Unable to load account data. Check your connection and try again."}
      </p>
      <button
        type="button"
        className="secondary"
        onClick={expired ? () => window.location.reload() : refresh}
      >
        {expired ? "Sign in" : "Try again"}
      </button>
    </div>
  );
}
