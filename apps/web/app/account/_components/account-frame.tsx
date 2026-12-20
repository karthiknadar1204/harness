import Link from "next/link";
import type { ReactNode } from "react";
import styles from "../account.module.css";

type Props = {
  section: "usage" | "devices";
  email: string;
  busy: boolean;
  signOut: () => void;
  children: ReactNode;
};

export function AccountFrame({
  section,
  email,
  busy,
  signOut,
  children,
}: Props) {
  return (
    <div className={styles.frame}>
      <div className={styles.accountBar}>
        <nav aria-label="Account">
          <Link
            href="/account/usage"
            aria-current={section === "usage" ? "page" : undefined}
          >
            Usage
          </Link>
          <Link
            href="/account/devices"
            aria-current={section === "devices" ? "page" : undefined}
          >
            Devices
          </Link>
        </nav>
        <div className={styles.identity}>
          <span>{email}</span>
          <button
            type="button"
            className={styles.linkButton}
            onClick={signOut}
            disabled={busy}
          >
            Sign out
          </button>
        </div>
      </div>
      {children}
    </div>
  );
}
