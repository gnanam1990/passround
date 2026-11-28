// Shared pieces of the Passround pages (M07, M07b): the page shell, banners and the risk notice. Links use the
// public paths the API serves (/, /me, /stats, /legal), not the /app/ build path.
import type { ReactNode } from "react";
import { RISK_NOTICE } from "./api.ts";

export function Risk() {
  return (
    <p className="pr-risk" role="note">
      {RISK_NOTICE}
    </p>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="pr">
      <header className="pr-top">
        <a className="pr-brand" href="/">
          Passround
        </a>
        <nav className="pr-nav" aria-label="Main">
          <a href="/me">Holdings</a>
          <a href="/stats">Stats</a>
          <a href="/legal">Legal</a>
        </nav>
      </header>
      <main className="pr-main">{children}</main>
    </div>
  );
}

export function Banner({ kind, children }: { kind: "success" | "retry" | "final" | "info"; children: ReactNode }) {
  return (
    <div className={`pr-banner pr-banner-${kind}`} role={kind === "final" || kind === "retry" ? "alert" : "status"}>
      {children}
    </div>
  );
}
