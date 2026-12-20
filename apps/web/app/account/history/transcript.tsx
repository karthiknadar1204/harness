"use client";

import {
  type HistoryDetail,
  historyDetailSchema,
} from "@repo/contracts/history";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  DataStatus,
  useAccountData,
  useAccountId,
} from "../_components/account-data";
import shared from "../account.module.css";
import {
  download,
  remove,
  type HistoryAction,
  type HistoryResult,
} from "./actions";
import styles from "./history.module.css";
import { UpdatedAt } from "./updated-at";

function BackLink() {
  return (
    <Link className={styles.back} href="/account/history">
      <span aria-hidden="true">←</span> Back to history
    </Link>
  );
}

function Missing() {
  return (
    <div className={shared.notice}>
      <p role="alert">
        Conversation unavailable. Check the account or return to history.
      </p>
    </div>
  );
}

function Messages({
  data,
  refresh,
}: {
  data: HistoryDetail;
  refresh: () => void;
}) {
  const accountId = useAccountId();
  const { messages, revision, updatedAt } = data;
  const [selected, setSelected] = useState(
    () => new Set(messages.map((m) => m.id)),
  );
  const [pending, setPending] = useState<HistoryAction | null>(null);
  const [result, setResult] = useState<HistoryResult | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const all = selected.size === messages.length;
  function toggle(id: string) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  }

  async function submit(action: HistoryAction) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(action);
    setResult(null);
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(20_000),
    ]);
    const context = { accountId, data, signal };
    try {
      const status =
        action === "delete"
          ? await remove(context)
          : await download(context, action, selected);
      if (controller.signal.aborted) return;
      if (status === "expired") return window.location.reload();
      setResult(status);
    } catch {
      if (!controller.signal.aborted)
        setResult(action === "delete" ? "deleteFailed" : "downloadFailed");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setPending(null);
        dialog.current?.close();
      }
    }
  }

  if (result === "missing") return <Missing />;
  if (result === "deleted") {
    return (
      <section className={shared.panel}>
        <div role="status">
          <h1 className={styles.completed}>Cloud copy deleted.</h1>
        </div>
        <p>
          Your local conversation, downloaded files and account usage are
          unchanged.
        </p>
      </section>
    );
  }
  if (result === "stale") {
    return (
      <div className={shared.notice}>
        <p role="alert">
          The shared messages changed. Review the latest copy before continuing.
        </p>
        <button onClick={refresh}>Reload conversation</button>
      </div>
    );
  }

  return (
    <>
      <div className={shared.pageHead}>
        <div>
          <h1>Shared conversation</h1>
          <p>
            Read-only · Revision {revision} · Updated{" "}
            <UpdatedAt value={updatedAt} />
          </p>
        </div>
        <button
          className={`secondary ${styles.remove}`}
          disabled={Boolean(pending)}
          onClick={() => dialog.current?.showModal()}
        >
          Delete cloud copy
        </button>
      </div>
      <section className={styles.selection} aria-label="Export messages">
        <div className={styles.count}>
          <span role="status">
            {selected.size} of {messages.length}{" "}
            {messages.length === 1 ? "message" : "messages"} selected
          </span>
          <button
            className={shared.linkButton}
            onClick={() =>
              setSelected(new Set(all ? [] : messages.map((m) => m.id)))
            }
            disabled={Boolean(pending)}
          >
            {all ? "Clear selection" : "Select all"}
          </button>
        </div>
        <div className={styles.formats}>
          <button
            className="secondary"
            onClick={() => submit("md")}
            disabled={!selected.size || Boolean(pending)}
          >
            {pending === "md" ? "Downloading…" : "Download Markdown"}
          </button>
          <button
            className="secondary"
            onClick={() => submit("json")}
            disabled={!selected.size || Boolean(pending)}
          >
            {pending === "json" ? "Downloading…" : "Download JSON"}
          </button>
        </div>
      </section>
      {result === "downloadFailed" && (
        <p role="alert">
          Download unavailable. Check your connection and try again.
        </p>
      )}
      {result === "deleteFailed" && (
        <div className={shared.notice}>
          <p role="alert">
            Unable to confirm deletion. Check the latest copy before retrying.
          </p>
          <button className="secondary" onClick={refresh}>
            Refresh
          </button>
        </div>
      )}
      <ol className={styles.messages} aria-label="Shared messages">
        {messages.map((message, index) => (
          <li key={message.id} className={shared.panel}>
            <div className={shared.panelHead}>
              <h2>
                {message.role === "user" ? "You" : "Harness"}
                <span className={shared.count}>{index + 1}</span>
              </h2>
              <label>
                <input
                  type="checkbox"
                  aria-label={`Select message ${index + 1}`}
                  checked={selected.has(message.id)}
                  disabled={Boolean(pending)}
                  onChange={() => toggle(message.id)}
                />
                Include in export
              </label>
            </div>
            <div className={styles.text} dir="auto">
              {message.text}
            </div>
          </li>
        ))}
      </ol>
      <dialog
        ref={dialog}
        aria-labelledby="delete-title"
        aria-describedby="delete-description"
        className={styles.dialog}
        onCancel={(event) => {
          if (pending) event.preventDefault();
        }}
      >
        <h2 id="delete-title">Delete cloud copy?</h2>
        <p id="delete-description">
          This permanently deletes the entire shared conversation, including
          messages you left out of the export. Retrying a queued upload cannot
          restore it. Your local history and usage records stay intact.
        </p>
        <div>
          <button
            className="secondary"
            disabled={Boolean(pending)}
            onClick={() => dialog.current?.close()}
          >
            Cancel
          </button>
          <button
            className={styles.danger}
            disabled={Boolean(pending)}
            onClick={() => submit("delete")}
          >
            {pending === "delete" ? "Deleting…" : "Delete cloud copy"}
          </button>
        </div>
      </dialog>
    </>
  );
}

export function Transcript({ exportId }: { exportId: string }) {
  const { state, refresh } = useAccountData(
    `/v1/history/${exportId}`,
    historyDetailSchema,
  );
  let transcript;
  if (state.status === "ready") {
    transcript =
      state.data.exportId === exportId ? (
        <Messages data={state.data} refresh={refresh} />
      ) : (
        <Missing />
      );
  } else if (state.status === "missing") {
    transcript = <Missing />;
  } else {
    transcript = <DataStatus status={state.status} refresh={refresh} />;
  }

  return (
    <>
      <BackLink />
      {transcript}
    </>
  );
}
