import Link from "next/link";
import type { ReactNode } from "react";
import styles from "../account.module.css";

const sections = {
  usage: "Usage",
  history: "History",
  devices: "Devices",
};

export type AccountSection = keyof typeof sections;

type Props = {
  section: AccountSection;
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
          {Object.entries(sections).map(([path, label]) => (
            <Link
              key={path}
              href={`/account/${path}`}
              aria-current={section === path ? "page" : undefined}
            >
              {label}
            </Link>
          ))}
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
