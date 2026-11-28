// Activity: tabs (All / Sent / Received / Pending), sort chips (Latest / Biggest / Oldest), an app filter, and a
// list of compact payment rows. A row's toggle opens its detail and timeline in place.
import { AnimatePresence, motion } from "motion/react";
import { ArrowDownLeft, ArrowUpRight, ChevronDown, Download, RotateCcw, Search, Send } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppLogo } from "./brand.tsx";
import { api, ApiError, CHANNEL_LABEL, usdc, usdcPlain, when, type Channel, type Detail, type Item } from "./lib.ts";
import { Sprite } from "./visuals.tsx";
import { getLang, stateLabel, t, type Key } from "./i18n.ts";

type Tab = "all" | "sent" | "received" | "pending";
type Sort = "latest" | "biggest" | "oldest";
const TABS: [Tab, Key][] = [
  ["all", "act.all"],
  ["sent", "act.sent"],
  ["received", "act.received"],
  ["pending", "act.pending"],
];
const SORTS: [Sort, Key][] = [
  ["latest", "act.latest"],
  ["biggest", "act.biggest"],
  ["oldest", "act.oldest"],
];
const DONE = new Set(["CONFIRMED", "CLAIMED", "RELEASED", "REFUNDED"]);
const BAD = new Set(["FAILED", "REJECTED", "REVERTED", "EXPIRED", "CANCELLED"]);
const tone = (state: string) => (DONE.has(state) ? "done" : BAD.has(state) ? "bad" : "wait");

// First page of each tab/sort/app filter, kept in memory for this page only so switching back is instant.
// It holds one wallet's payments, so it is cleared whenever that wallet signs out or its session ends.
const firstPages = new Map<string, { items: Item[]; next: string | null }>();
export function clearActivityCache(): void {
  firstPages.clear();
  details.clear();
}

// A payment's detail is fetched when the pointer reaches its card, so it is usually ready by the click.
// Entries live 15 seconds (states change); failures are not kept.
const details = new Map<string, { at: number; p: Promise<Detail> }>();
function prefetchDetail(intentId: string): Promise<Detail> {
  const hit = details.get(intentId);
  if (hit && Date.now() - hit.at < 15_000) return hit.p;
  const p = api<Detail>("GET", `/v1/me/payments/${intentId}`);
  details.set(intentId, { at: Date.now(), p });
  p.catch(() => details.delete(intentId));
  return p;
}

export function Activity({ channels, refreshKey }: { channels: Channel[]; refreshKey: number }) {
  const [tab, setTab] = useState<Tab>("all");
  const [sort, setSort] = useState<Sort>("latest");
  const [app, setApp] = useState<string>("");
  const [items, setItems] = useState<Item[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // The one payment whose details are open in place (a toggle on its row).
  const [open, setOpen] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [exporting, setExporting] = useState(false);
  const q = query.trim().toLowerCase();
  const shown = q
    ? items.filter((it) => it.counterparty.toLowerCase().includes(q) || usdc(it.amountMinor).includes(q))
    : items;

  // Every payment under the current tab, sort and app filter, as a CSV file (amounts are exact decimal USDC).
  async function exportCsv() {
    setExporting(true);
    try {
      const all: Item[] = [];
      let offset: string | null = "0";
      for (let page = 0; offset !== null && page < 40; page++) {
        const p = new URLSearchParams({ tab, sort, offset });
        if (app) p.set("channel", app);
        const r: { items: Item[]; next: string | null } = await api("GET", `/v1/me/activity?${p}`);
        all.push(...r.items);
        offset = r.next;
      }
      // Quote when needed, and never let a cell start like a spreadsheet formula.
      const cell = (raw: string) => {
        const s = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const rows = [
        ["date", "direction", "amount_usdc", "counterparty", "app", "status", "payment_id"],
        ...all.map((it) => [
          it.createdAt,
          it.direction.toLowerCase(),
          usdcPlain(it.amountMinor),
          it.counterparty,
          CHANNEL_LABEL[it.channel] ?? it.channel,
          stateLabel(it.state) ?? it.status,
          it.intentId,
        ]),
      ];
      const blob = new Blob([rows.map((r) => r.map(cell).join(",")).join("\n") + "\n"], { type: "text/csv" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `passround-payments-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } finally {
      setExporting(false);
    }
  }

  const seq = useRef(0);
  const load = useCallback(
    async (offset: string | null) => {
      const q = new URLSearchParams({ tab, sort });
      if (app) q.set("channel", app);
      const key = q.toString();
      if (offset) q.set("offset", offset);
      // A filter seen before shows its last first page at once; the fresh one replaces it when it arrives.
      const cached = offset ? undefined : firstPages.get(key);
      if (cached) {
        setItems(cached.items);
        setNext(cached.next);
      } else setLoading(true);
      const mine = ++seq.current;
      try {
        const r = await api<{ items: Item[]; next: string | null }>("GET", `/v1/me/activity?${q}`);
        if (mine !== seq.current) return; // a newer filter was picked meanwhile
        if (!offset) firstPages.set(key, r);
        setItems((prev) => (offset ? [...prev, ...r.items] : r.items));
        setNext(r.next);
      } finally {
        if (mine === seq.current) setLoading(false);
      }
    },
    [tab, sort, app],
  );
  useEffect(() => {
    void load(null);
  }, [load, refreshKey]);

  return (
    <section aria-label="Activity">
      <div className="bar">
        <div className="tabs" role="tablist">
          {TABS.map(([k, label]) => (
            <button
              key={k}
              role="tab"
              aria-selected={tab === k}
              className={`tab ${tab === k ? "active" : ""}`}
              onClick={() => setTab(k)}
            >
              {tab === k && (
                <motion.span
                  layoutId="tab-pill"
                  className="tab-pill"
                  transition={{ type: "spring", bounce: 0.25, duration: 0.5 }}
                />
              )}
              {t(label)}
            </button>
          ))}
        </div>
        <div className="chips">
          <label className="search">
            <Search size={15} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("act.search")}
              aria-label="Search payments"
            />
          </label>
          {SORTS.map(([k, label]) => (
            <button key={k} className={`chip ${sort === k ? "on" : ""}`} onClick={() => setSort(k)}>
              {t(label)}
            </button>
          ))}
          <select className="chip" value={app} onChange={(e) => setApp(e.target.value)} aria-label="Chat app">
            <option value="">{t("act.everyApp")}</option>
            {[...new Set<Channel>([...channels, "WEB"])].map((c) => (
              <option key={c} value={c}>
                {CHANNEL_LABEL[c]}
              </option>
            ))}
          </select>
          <button
            className="btn small"
            onClick={() => void exportCsv()}
            disabled={exporting || items.length === 0}
            title="Download these payments as a CSV file"
          >
            <Download size={15} /> {exporting ? "Exporting…" : "CSV"}
          </button>
        </div>
      </div>

      {!loading && shown.length === 0 ? (
        <div className="empty">
          <Sprite />
          <div>{q ? `No payments match "${query.trim()}".` : t("act.empty")}</div>
        </div>
      ) : (
        <motion.ul
          className="pay-list"
          key={`${tab}-${sort}-${app}`}
          initial="hidden"
          animate="show"
          variants={{ show: { transition: { staggerChildren: 0.02 } } }}
        >
          {shown.map((it) => (
            <PaymentRow
              key={it.intentId}
              item={it}
              open={open === it.intentId}
              onToggle={() => setOpen((o) => (o === it.intentId ? null : it.intentId))}
            />
          ))}
        </motion.ul>
      )}
      {next && (
        <div style={{ display: "grid", placeItems: "center", marginTop: 22 }}>
          <button className="btn" disabled={loading} onClick={() => void load(next)}>
            {loading ? t("act.loading") : t("act.older")}
          </button>
        </div>
      )}
    </section>
  );
}

/** One payment as a compact row; its toggle opens the details (status, type, Base transaction, timeline) in place. */
function PaymentRow({ item, open, onToggle }: { item: Item; open: boolean; onToggle: () => void }) {
  const out = item.direction === "SENT";
  return (
    <motion.li
      className={open ? "pay-row open" : "pay-row"}
      variants={{
        hidden: { opacity: 0, y: 8 },
        show: { opacity: 1, y: 0, transition: { type: "spring", stiffness: 420, damping: 32 } },
      }}
    >
      <button
        className="pay-head"
        onClick={onToggle}
        onPointerEnter={() => item.channel !== "CHAIN" && prefetchDetail(item.intentId)}
        onPointerDown={() => item.channel !== "CHAIN" && prefetchDetail(item.intentId)}
        aria-expanded={open}
      >
        <span className={`dir ${out ? "out" : "in"}`}>
          {out ? <ArrowUpRight size={16} /> : <ArrowDownLeft size={16} />}
        </span>
        <span className="pay-who">
          <b>
            {out ? "To" : "From"} {item.counterparty}
          </b>
          <small>
            <AppLogo channel={item.channel} size={12} /> {CHANNEL_LABEL[item.channel] ?? item.channel} ·{" "}
            {when(item.createdAt)}
          </small>
        </span>
        <span className={`status ${tone(item.state)}`}>
          {getLang() === "en" ? item.status : stateLabel(item.state)}
        </span>
        <span className="pay-amt num">
          {out ? "−" : "+"}
          {usdc(item.amountMinor)}
          <small>USDC</small>
        </span>
        <ChevronDown className="pay-chev" size={18} aria-hidden />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            className="pay-body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2, ease: "easeOut" }}
          >
            <PaymentDetail item={item} />
          </motion.div>
        )}
      </AnimatePresence>
    </motion.li>
  );
}

/** DR-0067: USDC that reached the wallet outside Passround: when, from whom, and its transaction on the explorer. */
function ChainDetail({ item }: { item: Item }) {
  return (
    <div className="pay-detail">
      <dl className="kv">
        <dt>{t("detail.started")}</dt>
        <dd>{new Date(item.createdAt).toLocaleString()}</dd>
        <dt>{t("detail.arcTx")}</dt>
        <dd className="mono">
          <a href={`https://explorer.testnet.arc.io/tx/${item.txHash}`} target="_blank" rel="noopener noreferrer">
            {item.txHash?.slice(0, 10)}…{item.txHash?.slice(-6)}
          </a>
        </dd>
      </dl>
      <p className="muted" style={{ fontSize: 13 }}>
        Sent to your address outside Passround, so there is no Passround timeline. It is in your balance.
      </p>
    </div>
  );
}

function PaymentDetail({ item }: { item: Item }) {
  const [d, setD] = useState<Detail | null>(null);
  const chain = item.channel === "CHAIN";
  useEffect(() => {
    if (!chain) void prefetchDetail(item.intentId).then(setD, () => setD(null));
  }, [item.intentId, chain]);
  if (chain) return <ChainDetail item={item} />;
  const out = item.direction === "SENT";
  return (
    <div className="pay-detail">
      <dl className="kv">
        <dt>{t("detail.status")}</dt>
        <dd>
          <span className={`status ${tone(item.state)}`}>{stateLabel(item.state) ?? item.status}</span>
        </dd>
        <dt>{t("detail.type")}</dt>
        <dd>{d ? (d.mode === 3 ? t("type.direct") : d.mode === 2 ? t("type.held") : t("type.claim")) : "…"}</dd>
        <dt>{t("detail.started")}</dt>
        <dd>{new Date(item.createdAt).toLocaleString()}</dd>
        {d?.settlementTx && (
          <>
            <dt>{t("detail.arcTx")}</dt>
            <dd className="mono">
              {d.settlementTx.slice(0, 10)}…{d.settlementTx.slice(-6)}
            </dd>
          </>
        )}
      </dl>
      {out && (item.state === "RELEASABLE" || item.state === "REFUNDABLE") ? (
        <PaymentAction intentId={item.intentId} action={item.state === "RELEASABLE" ? "release" : "refund"} />
      ) : null}
      <ol className="timeline">
        {(d?.timeline ?? []).map((step, i) => (
          <li key={`${step.state}-${i}`}>
            <span className="tl-dot" style={DONE.has(step.state) ? { background: "var(--accent)" } : undefined} />
            <div style={{ fontWeight: 600 }}>{stateLabel(step.state) ?? step.state}</div>
            <div className="muted" style={{ fontSize: 13 }}>
              {new Date(step.at).toLocaleString()}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

/**
 * DR-0036: one tap to release a held payment (the recipient connected a wallet) or to get an expired one back,
 * from whichever chat it was sent. Opens the release or refund page, where this wallet's passkey signs it.
 */
function PaymentAction({ intentId, action }: { intentId: string; action: "release" | "refund" }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  async function go() {
    setErr("");
    setBusy(true);
    try {
      const r = await api<{ url: string }>("POST", `/v1/me/payments/${intentId}/act`, { action });
      window.location.href = r.url;
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "Could not open it.");
      setBusy(false);
    }
  }
  return (
    <div style={{ margin: "12px 0" }}>
      <div className="muted" style={{ fontSize: 13, marginBottom: 8 }}>
        {action === "release" ? t("act.releaseNote") : t("act.refundNote")}
      </div>
      <button className="btn" disabled={busy} onClick={() => void go()}>
        {action === "release" ? <Send size={16} /> : <RotateCcw size={16} />}{" "}
        {busy ? t("act.opening") : action === "release" ? t("act.release") : t("act.refund")}
      </button>
      {err ? (
        <div className="err" role="alert">
          {err}
        </div>
      ) : null}
    </div>
  );
}
