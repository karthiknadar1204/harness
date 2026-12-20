"use client";

import Link from "next/link";
import { useIdentity } from "../../lib/use-identity";

export function AccountLink() {
  const identity = useIdentity();
  const signedIn = identity.kind === "ready" && identity.account;
  return (
    <Link
      className="button secondary"
      href={signedIn ? "/account/usage" : "/login"}
    >
      {signedIn ? "My account" : "Sign in"}
    </Link>
  );
}
