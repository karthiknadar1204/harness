"use client";

import { useEffect, useState } from "react";
import styles from "../account.module.css";

type State<T> =
  | { status: "pending" }
  | { status: "error" | "expired" }
  | { status: "ready"; data: T };

type ResponseState<T> = { url: string; revision: number; result: State<T> };

export function useAccountData<T>(
  url: string,
  schema: { parse(value: unknown): T },
) {
  const [revision, setRevision] = useState(0);
  const [response, setResponse] = useState<ResponseState<T> | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    async function load(): Promise<State<T>> {
      const result = await fetch(url, {
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(20_000),
        ]),
      });
      if (result.status === 401) return { status: "expired" };
      if (!result.ok) return { status: "error" };
      return { status: "ready", data: schema.parse(await result.json()) };
    }
    function done(result: State<T>) {
      if (!controller.signal.aborted) setResponse({ url, revision, result });
    }
    void load().then(done, () => done({ status: "error" }));
    return () => controller.abort();
  }, [revision, schema, url]);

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
  status: "pending" | "error" | "expired";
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
