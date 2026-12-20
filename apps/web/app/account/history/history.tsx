"use client";

import {
  type HistoryList,
  historyListSchema,
  historyPageSize,
  historyQuerySchema,
} from "@repo/contracts/history";
import Link from "next/link";
import { type FormEvent, useState } from "react";
import { DataStatus, useAccountData } from "../_components/account-data";
import shared from "../account.module.css";
import styles from "./history.module.css";
import { UpdatedAt } from "./updated-at";

function Privacy() {
  return (
    <aside className={styles.privacy} aria-label="History controls">
      <h2>Control your history</h2>
      <dl>
        <div>
          <dt>Share a copy</dt>
          <dd>
            Use <code>/share-history</code> in the CLI to select, redact and
            review messages before uploading.
          </dd>
        </div>
        <div>
          <dt>Pause uploads</dt>
          <dd>
            <code>/share-history pause</code> clears the current conversation’s
            queued upload. Shared copies stay here.
          </dd>
        </div>
        <div>
          <dt>Remove a copy</dt>
          <dd>
            Open a conversation to delete its cloud copy. Use{" "}
            <code>/delete</code> in the CLI to remove a local conversation
            separately.
          </dd>
        </div>
      </dl>
    </aside>
  );
}

function Results({
  data,
  offset,
  searching,
  go,
}: {
  data: HistoryList;
  offset: number;
  searching: boolean;
  go: (offset: number) => void;
}) {
  const { items, nextOffset } = data;
  if (!items.length) {
    return (
      <div className={styles.empty} role="status">
        <h2>
          {offset > 0
            ? "No more conversations"
            : searching
              ? "No matching conversations"
              : "No conversations shared yet"}
        </h2>
        {offset > 0 ? (
          <button className="secondary" onClick={() => go(0)}>
            First page
          </button>
        ) : (
          <p>
            {searching
              ? "Try another phrase or clear the search."
              : "Your history stays on your device until you share selected messages from the CLI."}
          </p>
        )}
      </div>
    );
  }

  return (
    <>
      <div className={shared.panelHead}>
        <h2>{searching ? "Search results" : "Shared conversations"}</h2>
        <span className={styles.range} role="status">
          {offset === 0 && nextOffset === null
            ? `${items.length} ${items.length === 1 ? "conversation" : "conversations"}`
            : `Showing ${offset + 1}–${offset + items.length}`}
        </span>
      </div>
      <ul className={styles.items}>
        {items.map((item) => (
          <li key={item.exportId}>
            <Link href={`/account/history/${item.exportId}`} prefetch={false}>
              <div>
                <span className={styles.preview} dir="auto">
                  {item.preview.trim() || "Shared conversation"}
                </span>
                <p>
                  {item.messageCount}{" "}
                  {item.messageCount === 1 ? "message" : "messages"} · Revision{" "}
                  {item.revision}
                </p>
              </div>
              <UpdatedAt value={item.updatedAt} />
              <span className={styles.arrow} aria-hidden="true">
                →
              </span>
            </Link>
          </li>
        ))}
      </ul>
      {(offset > 0 || nextOffset !== null) && (
        <nav className={styles.pages} aria-label="History pages">
          <button
            className="secondary"
            disabled={offset === 0}
            onClick={() => go(Math.max(0, offset - historyPageSize))}
          >
            Previous
          </button>
          <button
            className="secondary"
            disabled={nextOffset === null}
            onClick={() => {
              if (nextOffset !== null) go(nextOffset);
            }}
          >
            Next
          </button>
        </nav>
      )}
    </>
  );
}

export function History() {
  const [draft, setDraft] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (offset) params.set("offset", String(offset));
  const { state, refresh } = useAccountData(
    params.size ? `/v1/history?${params}` : "/v1/history",
    historyListSchema,
  );

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = historyQuerySchema.safeParse({ q: draft });
    if (!parsed.success) return setInvalid(true);
    const term = parsed.data.q ?? "";
    if (term === query && offset === 0) refresh();
    setQuery(term);
    setOffset(0);
  }

  function clear() {
    setInvalid(false);
    setDraft("");
    setQuery("");
    setOffset(0);
  }

  return (
    <>
      <div className={shared.pageHead}>
        <div>
          <h1>Conversation history</h1>
          <p>
            Only messages you chose to share appear here. Conversations are
            read-only.
          </p>
        </div>
        <button
          className="secondary"
          onClick={refresh}
          disabled={state.status === "pending"}
        >
          Refresh
        </button>
      </div>
      <div className={styles.layout}>
        <section className={shared.panel} aria-label="Conversations">
          <form role="search" className={styles.search} onSubmit={search}>
            <input
              type="search"
              aria-label="Search history"
              aria-invalid={invalid}
              aria-describedby={invalid ? "search-error" : undefined}
              autoComplete="off"
              spellCheck={false}
              placeholder="Search shared messages"
              maxLength={120}
              value={draft}
              onChange={(event) => {
                setInvalid(false);
                setDraft(event.currentTarget.value);
              }}
            />
            <button type="submit">Search</button>
            {(draft || query) && (
              <button
                type="button"
                className={shared.linkButton}
                onClick={clear}
              >
                Clear
              </button>
            )}
            {invalid && (
              <p id="search-error" role="alert">
                Use up to 120 characters without hidden text.
              </p>
            )}
          </form>
          {state.status === "ready" ? (
            <Results
              data={state.data}
              offset={offset}
              searching={Boolean(query)}
              go={setOffset}
            />
          ) : (
            <DataStatus status={state.status} refresh={refresh} />
          )}
        </section>
        <Privacy />
      </div>
    </>
  );
}
