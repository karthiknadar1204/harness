"use client";

import { type Device, devicesSchema } from "@repo/contracts/devices";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { DataStatus, useAccountData } from "../_components/account-data";
import shared from "../account.module.css";
import styles from "./devices.module.css";

const labels = {
  cli: "Harness CLI",
  browser: "Browser",
  other: "Other session",
};

const date = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function SessionName({ device }: { device: Device }) {
  return (
    <span className={styles.name}>
      {labels[device.kind]}
      <code>#{device.id.slice(-8)}</code>
    </span>
  );
}

function SessionIcon({ kind }: { kind: Device["kind"] }) {
  return (
    <span className={styles.icon} aria-hidden="true">
      <svg
        width="23"
        height="23"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {kind === "cli" ? (
          <>
            <rect x="2" y="4" width="20" height="16" rx="3" />
            <path d="m6 9 3 3-3 3M12 15h5" />
          </>
        ) : kind === "browser" ? (
          <>
            <rect x="2" y="4" width="20" height="16" rx="3" />
            <path d="M2 9h20M6 6.5h.1M9 6.5h.1" />
          </>
        ) : (
          <>
            <rect x="6" y="2" width="12" height="20" rx="3" />
            <path d="M11 18.5h2" />
          </>
        )}
      </svg>
    </span>
  );
}

function ConfirmRevoke({
  device,
  cancel,
  complete,
}: {
  device: Device;
  cancel: () => void;
  complete: (message: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  async function revoke() {
    setError("");
    setPending(true);
    try {
      const response = await fetch(
        `/v1/devices/${encodeURIComponent(device.id)}`,
        {
          method: "DELETE",
          cache: "no-store",
          credentials: "same-origin",
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (response.status === 204) return complete("Access revoked.");
      if (response.status === 404)
        return complete("This session is no longer active.");
      if (response.status === 401) return window.location.reload();
      setError(
        response.status === 409
          ? "Sign out to end your current session."
          : "Could not revoke access. Refresh the device list and try again.",
      );
    } catch {
      setError(
        "Unable to confirm revocation. Refresh the device list before retrying.",
      );
    }
    setPending(false);
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby="revoke-title"
      className={styles.dialog}
      onCancel={(event) => {
        event.preventDefault();
        if (!pending) cancel();
      }}
    >
      <h2 id="revoke-title">Revoke access?</h2>
      <div className={styles.selected}>
        <SessionName device={device} />
        <p>Signed in {date.format(new Date(device.createdAt))} UTC</p>
      </div>
      <p>
        This session will need to sign in again. Your usage records and local
        files will stay intact.
      </p>
      {error && <p role="alert">{error}</p>}
      <div className={styles.buttons}>
        <button
          type="button"
          className="secondary"
          disabled={pending}
          onClick={cancel}
        >
          Cancel
        </button>
        <button
          type="button"
          className={styles.danger}
          disabled={pending}
          onClick={revoke}
        >
          {pending ? "Revoking…" : "Revoke access"}
        </button>
      </div>
    </dialog>
  );
}

export function Devices() {
  const { state, refresh } = useAccountData("/v1/devices", devicesSchema);
  const [selected, setSelected] = useState<Device | null>(null);
  const [notice, setNotice] = useState("");
  function complete(message: string) {
    setSelected(null);
    setNotice(message);
    refresh();
  }
  return (
    <>
      <div className={shared.pageHead}>
        <div>
          <h1>Devices</h1>
          <p>
            Review active sessions for your Harness account. Times are in UTC.
          </p>
        </div>
        <Link href="/device" className="button">
          Verify a device <span aria-hidden="true">→</span>
        </Link>
      </div>
      {notice && (
        <p className={styles.success} role="status">
          {notice}
        </p>
      )}
      {state.status !== "ready" ? (
        <DataStatus status={state.status} refresh={refresh} />
      ) : (
        <section className={shared.panel}>
          <div className={shared.panelHead}>
            <h2>
              Active sessions{" "}
              <span className={shared.count}>{state.data.devices.length}</span>
            </h2>
            <button
              className={shared.linkButton}
              onClick={() => {
                setNotice("");
                refresh();
              }}
            >
              Refresh
            </button>
          </div>
          <ul className={styles.devices}>
            {state.data.devices.map((device) => (
              <li key={device.id}>
                <SessionIcon kind={device.kind} />
                <div className={styles.info}>
                  <SessionName device={device} />
                  <p>
                    Signed in{" "}
                    <time dateTime={device.createdAt}>
                      {date.format(new Date(device.createdAt))}
                    </time>
                  </p>
                </div>
                <p className={styles.expiry}>
                  Expires{" "}
                  <time dateTime={device.expiresAt}>
                    {date.format(new Date(device.expiresAt))}
                  </time>
                </p>
                {device.current ? (
                  <span className={styles.current}>This session</span>
                ) : (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => setSelected(device)}
                  >
                    Revoke
                  </button>
                )}
              </li>
            ))}
          </ul>
          {!state.data.devices.length && <p>No active sessions found.</p>}
          {!state.data.devices.some((d) => d.kind === "cli") && (
            <p className={styles.hint}>
              To connect a terminal, run <code>harness login</code> and verify
              the code on this device.
            </p>
          )}
        </section>
      )}
      {selected && (
        <ConfirmRevoke
          device={selected}
          cancel={() => setSelected(null)}
          complete={complete}
        />
      )}
    </>
  );
}
