// M07 gift pages in the Base theme (04-UIUX-SPEC.md 4): landing, approval, gift card and claim, stats, legal.
// Phone first. Everything a person typed is rendered as text (React escapes it). Pages that lead to a transaction
// show the risk notice.
import { useEffect, useMemo, useState } from "react";
import "./gifts.css";
import { Banner, Risk, Shell } from "./ui.tsx";
import { HoldingsPage, LinkPage, signIn } from "./account.tsx";
import {
  ApiError,
  call,
  hasLinkSecret,
  passkeySign,
  shares,
  takePrincipal,
  type GiftCardData,
  type StatsData,
} from "./api.ts";

const BASE = "/app";
const COUNTRIES: [string, string][] = [
  ["", "Choose your country"],
  ["ID", "Indonesia"],
  ["IN", "India"],
  ["NG", "Nigeria"],
  ["PH", "Philippines"],
  ["BR", "Brazil"],
  ["DE", "Germany"],
  ["FR", "France"],
  ["SG", "Singapore"],
  ["AE", "United Arab Emirates"],
  ["GB", "United Kingdom"],
  ["US", "United States"],
];

export function giftRoute(pathname: string): string | null {
  // The landing is the site root "/" (and /app/home in development); /app/ itself stays the lifted dashboard.
  if (pathname === "/") return "landing";
  const p = pathname.startsWith(BASE) ? pathname.slice(BASE.length) || "/" : pathname;
  if (p === "/home") return "landing";
  if (/^\/a\/[A-Za-z0-9_-]{16,64}$/.test(p)) return "approval";
  if (/^\/g\/[A-Za-z0-9_-]{10,32}$/.test(p)) return "gift";
  if (p === "/me") return "holdings";
  if (p === "/link") return "link";
  if (p === "/stats") return "stats";
  if (p === "/legal") return "legal";
  return null;
}

const lastPart = () => location.pathname.split("/").pop() ?? "";

// ------------------------------------------------------------------ landing

function Landing() {
  const [stats, setStats] = useState<StatsData | null>(null);
  useEffect(() => {
    call<StatsData>("GET", "/v1/public/stats").then(setStats, () => setStats(null));
  }, []);
  return (
    <Shell>
      <section className="pr-hero">
        <h1>Gift a stock in any chat</h1>
        <p>Send a slice of a tokenized stock on Base to a friend or a whole group. They open it with a passkey.</p>
      </section>
      <ol className="pr-steps">
        <li>
          <b>Type /give</b> in Telegram: <code>/give 1 NVDA to this group 5 slots</code>.
        </li>
        <li>
          <b>Approve</b> with your passkey. Nothing moves until you do.
        </li>
        <li>
          <b>Friends claim</b> a slot. Anything not claimed comes back to you.
        </li>
      </ol>
      {stats && (
        <p className="pr-strip" aria-label="Live stats">
          <span>{stats.giftsFunded} gifts</span> · <span>{stats.slotsClaimed} slots claimed</span> ·{" "}
          <a href="/stats">How we count</a>
        </p>
      )}
      <Risk />
    </Shell>
  );
}

// ------------------------------------------------------------------ approval

interface Approval {
  approvalId: string;
  kind: "FUND" | "CLAIM";
  state: string;
  userOpHash: string;
}

function ApprovalPage() {
  const id = lastPart();
  const [a, setA] = useState<Approval | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  useEffect(() => {
    call<Approval>("GET", `/v1/approvals/${id}`).then(setA, (e: Error) => setErr(e.message));
  }, [id]);
  const approve = async () => {
    if (!a) return;
    setBusy(true);
    setErr(null);
    try {
      const assertion = await passkeySign(a.userOpHash);
      await call("POST", `/v1/approvals/${id}/submit`, { assertion });
      setDone(true);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell>
      <h1>Approve your gift</h1>
      {err && <Banner kind="final">{err}</Banner>}
      {a?.state === "EXPIRED" && <Banner kind="info">This approval has expired. Send /give again in your chat.</Banner>}
      {a && a.state !== "PENDING" && a.state !== "EXPIRED" && !done && (
        <Banner kind="info">This gift was already approved.</Banner>
      )}
      {done ? (
        <Banner kind="success">Your gift is on its way. The chat will show it in a moment.</Banner>
      ) : (
        a?.state === "PENDING" && (
          <>
            <p>
              Check the gift in your chat, then approve it here. Passround never asks for a password or a recovery
              phrase.
            </p>
            <button className="pr-btn" onClick={approve} disabled={busy}>
              {busy ? "Waiting for your passkey…" : "Approve with your passkey"}
            </button>
          </>
        )
      )}
      <Risk />
    </Shell>
  );
}

// ------------------------------------------------------------------ gift card and claim

function useClock(ms = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function countdown(to: number, now: number): string {
  const s = Math.max(0, Math.floor((to - now) / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

function Dots({ slots }: { slots: GiftCardData["slots"] }) {
  const open = slots.filter((s) => s.state === "OPEN").length;
  return (
    <div className="pr-dots" role="img" aria-label={`${open} of ${slots.length} slots open`}>
      {slots.map((s) => (
        <span key={s.slot} className={s.state === "OPEN" ? "pr-dot pr-dot-open" : "pr-dot"} />
      ))}
    </div>
  );
}

type Outcome =
  | { kind: "success" }
  | { kind: "retry"; text: string }
  | { kind: "final" }
  | { kind: "signin" }
  | { kind: "error"; text: string };

const RETRY_TEXT: Record<string, string> = {
  SIGNAL_EXCLUDED_COUNTRY:
    "This gift can't be opened from where you are right now. Try again later from another place.",
  SIGNAL_UNKNOWN: "We could not confirm your country. Turn off a VPN or private relay and try again.",
  TOKEN_POLICY_BLOCKS_ADDRESS: "The stock's issuer does not allow this account right now. Try again later.",
  TOKEN_PAUSED: "This stock is paused for a moment. Try again later.",
};

interface EligibilityReply {
  eligibility: { result: string; reason: string };
  claim: { approvalId: string; userOpHash: string } | null;
}

function GiftPage() {
  const code = lastPart();
  const [g, setG] = useState<GiftCardData | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [country, setCountry] = useState("");
  const [adult, setAdult] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<Outcome | null>(null);
  const now = useClock();
  useMemo(() => takePrincipal(), []);
  useEffect(() => {
    call<GiftCardData>("GET", `/v1/gifts/${code}`).then(setG, (e: ApiError) =>
      setLoadErr(e.status === 404 ? "We could not find this gift." : e.message),
    );
  }, [code]);
  if (loadErr)
    return (
      <Shell>
        <Banner kind="info">{loadErr}</Banner>
      </Shell>
    );
  if (!g)
    return (
      <Shell>
        <p aria-busy="true">Loading the gift…</p>
      </Shell>
    );
  const opens = Date.parse(g.notBefore);
  const ended = g.status === "CLOSED" || Date.parse(g.expiresAt) < now;
  const slot = g.slots.find((s) => s.state === "OPEN")?.slot;
  const claim = async () => {
    if (slot === undefined) return;
    setBusy(true);
    setOut(null);
    try {
      // A declared excluded country or "under 18" is a final answer that needs no passkey; the server decides.
      let assertion: Record<string, unknown> = {};
      if (country !== "US" && country !== "GB" && adult) {
        const s = await call<{ token: string; challenge: string }>("POST", `/v1/claims/${g.giftId}/start`);
        assertion = { token: s.token, response: await passkeySign(s.challenge) };
      }
      const r = await call<EligibilityReply>("POST", `/v1/claims/${g.giftId}/eligibility`, {
        slot,
        declaredCountry: country,
        declaredAdult: adult,
        assertion,
      });
      if (r.eligibility.result === "ELIGIBLE" && r.claim) {
        const sig = await passkeySign(r.claim.userOpHash);
        await call("POST", `/v1/approvals/${r.claim.approvalId}/submit`, { assertion: sig });
        setOut({ kind: "success" });
      } else if (r.eligibility.result === "RETRY")
        setOut({ kind: "retry", text: RETRY_TEXT[r.eligibility.reason] ?? "Please try again later." });
      else setOut({ kind: "final" });
    } catch (e) {
      // A link gift is claimed by a signed-in Passround user: sign in here, then claim again.
      if (e instanceof ApiError && e.status === 401 && hasLinkSecret()) setOut({ kind: "signin" });
      else setOut({ kind: "error", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const signInThenClaim = async () => {
    setBusy(true);
    try {
      await signIn();
    } catch (e) {
      setBusy(false);
      setOut({ kind: "error", text: (e as Error).message });
      return;
    }
    await claim();
  };
  const sendBack = async () => {
    if (slot === undefined) return;
    setBusy(true);
    try {
      await call("POST", `/v1/claims/${g.giftId}/decline`, { slot });
      setOut({ kind: "final" });
    } catch (e) {
      setOut({ kind: "error", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const per = shares(g.amountPerSlotRaw);
  const canClaim = !ended && opens <= now && slot !== undefined && out?.kind !== "success" && out?.kind !== "final";
  return (
    <Shell>
      <article className="pr-card">
        <p className="pr-chip">{g.symbol}</p>
        <h1>
          {per} {g.symbol} <span className="pr-sub">(tokenized) per slot</span>
        </h1>
        {g.message && <p className="pr-msg">“{g.message}”</p>}
        <Dots slots={g.slots} />
        {opens > now ? (
          <p className="pr-unlock">Opens in {countdown(opens, now)}</p>
        ) : ended ? (
          <Banner kind="info">This gift has ended. Anything not claimed went back to the sender.</Banner>
        ) : slot === undefined ? (
          <Banner kind="info">All slots are taken.</Banner>
        ) : null}
      </article>
      {out?.kind === "success" && (
        <Banner kind="success">
          You got {per} {g.symbol}. It is in your Passround account. <a href="/me">See your holdings</a>
        </Banner>
      )}
      {out?.kind === "retry" && (
        <>
          <Banner kind="retry">{out.text}</Banner>
          <button className="pr-btn pr-btn-quiet" type="button" disabled={busy} onClick={() => void sendBack()}>
            Send it back to the sender
          </button>
        </>
      )}
      {out?.kind === "final" && (
        <Banner kind="final">
          This gift can't be opened here, so it went back to the sender. Thank you for checking.
        </Banner>
      )}
      {out?.kind === "error" && <Banner kind="final">{out.text}</Banner>}
      {out?.kind === "signin" && (
        <>
          <Banner kind="info">Sign in with your Passround passkey to open this gift.</Banner>
          <button className="pr-btn" type="button" disabled={busy} onClick={() => void signInThenClaim()}>
            Sign in to claim
          </button>
        </>
      )}
      {canClaim && (
        <form
          className="pr-form"
          onSubmit={(e) => {
            e.preventDefault();
            void claim();
          }}
        >
          <label htmlFor="pr-country">Country</label>
          <select id="pr-country" value={country} onChange={(e) => setCountry(e.target.value)} required>
            {COUNTRIES.map(([v, n]) => (
              <option key={v} value={v}>
                {n}
              </option>
            ))}
          </select>
          <label className="pr-check">
            <input type="checkbox" checked={adult} onChange={(e) => setAdult(e.target.checked)} /> I am 18 or older
          </label>
          <p className="pr-privacy">
            We check this because tokenized stocks are not available everywhere. We store only your country code.
          </p>
          <button className="pr-btn" type="submit" disabled={busy || !country}>
            {busy ? "Checking…" : "Claim with your passkey"}
          </button>
        </form>
      )}
      <Risk />
    </Shell>
  );
}

// ------------------------------------------------------------------ stats and legal

function StatsPage() {
  const [s, setS] = useState<StatsData | null>(null);
  const [err, setErr] = useState(false);
  useEffect(() => {
    call<StatsData>("GET", "/v1/public/stats").then(setS, () => setErr(true));
  }, []);
  const rows: [string, number][] = s
    ? [
        ["Gifts", s.giftsFunded],
        ["Slots", s.slotsFunded],
        ["Claimed", s.slotsClaimed],
        ["Returned", s.slotsRefunded],
      ]
    : [];
  return (
    <Shell>
      <h1>Stats</h1>
      {err && <Banner kind="info">Stats are not available right now.</Banner>}
      {s && (
        <dl className="pr-stats">
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {s && s.recent.length > 0 && (
        <ul className="pr-list">
          {s.recent.map((r) => (
            <li key={r.tx}>
              {r.kind} —{" "}
              <a href={r.url} rel="noopener noreferrer" target="_blank">
                view on BaseScan
              </a>
            </li>
          ))}
        </ul>
      )}
      <h2>How these numbers are counted</h2>
      <p>
        Every number comes from the gift vault's own events on Base (GiftFunded, SlotClaimed and SlotRefunded), not from
        our database, so anyone can check them on BaseScan.
      </p>
    </Shell>
  );
}

function LegalPage() {
  return (
    <Shell>
      <h1>Legal</h1>
      <h2>Owner permissions</h2>
      <p>
        The vault owner cannot move gift funds, block refunds or cancels, or change a gift. The owner can lower limits
        and pause new gifts at once; raising limits, adding a stock or changing the signer waits 2 days in public.
      </p>
      <h2>Privacy</h2>
      <p>
        We store your country code and your answer to the age question, never your IP address, and delete them 30 days
        after the gift closes.
      </p>
      <h2>Terms</h2>
      <p>
        Passround is software that moves tokens you approve. It holds gifts in an open-source contract until claimed.
      </p>
      <Risk />
    </Shell>
  );
}

export function GiftApp({ route }: { route: string }) {
  switch (route) {
    case "approval":
      return <ApprovalPage />;
    case "gift":
      return <GiftPage />;
    case "holdings":
      return <HoldingsPage />;
    case "link":
      return <LinkPage />;
    case "stats":
      return <StatsPage />;
    case "legal":
      return <LegalPage />;
    default:
      return <Landing />;
  }
}
