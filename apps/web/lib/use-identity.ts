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
    function onRestore(event: PageTransitionEvent) {
      if (event.persisted) void refresh();
    }
    window.addEventListener("pageshow", onRestore);
    window.addEventListener("focus", refresh);
    return () => {
      request.abort();
      window.removeEventListener("pageshow", onRestore);
      window.removeEventListener("focus", refresh);
    };
  }, []);

  return identity;
}
