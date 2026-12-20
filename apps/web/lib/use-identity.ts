"use client";

import type { Account } from "@repo/contracts/account";
import { useEffect, useState } from "react";
import { currentAccount } from "./auth-client";

type Identity =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "ready"; account: Account | null };

export function useIdentity() {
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
