// M07b account pages (04-UIUX-SPEC.md 4): passkey setup from the bot's link (/link), sign in, holdings with the
// account address and QR (/me), the give sheet with a live preview (link gifts), and the sender's gifts with
// per-slot states. Every value a person typed is rendered as text.
import { useEffect, useId, useState } from "react";
import { QrCode } from "../QrCode.tsx";
import { ApiError, call, passkeyCreate, passkeySign, passkeySignIn, rawShares, shares, takeFragment } from "./api.ts";
import { Banner, Risk, Shell } from "./ui.tsx";

interface Holding {
  symbol: string;
  address: string;
  balanceRaw: string;
}
interface SenderGift {
  giftCode: string;
  symbol: string;
  amountPerSlotRaw: string;
  slots: { slot: number; state: string }[];
  status: string;
  expiresAt: string;
}
interface Draft {
  approvalId: string;
  giftUrl: string;
}

/** Signs in with a passkey; the API sets an HttpOnly session cookie. */
export async function signIn(): Promise<void> {
  const s = await call<{ token: string; challenge: string }>("POST", "/v1/web/signin/start", {});
  const { credentialId, assertion } = await passkeySignIn(s.challenge);
  await call("POST", "/v1/web/signin", { token: s.token, credentialId, assertion });
}

const message = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

// ------------------------------------------------------------------ setup link

export function LinkPage() {
  const [token] = useState(() => takeFragment().t);
  const [ch, setCh] = useState<{ challenge: string; proofChallenge: string; rpId: string } | null>(null);
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!token) {
      setErr("This setup link is incomplete. Send /setup to the bot again for a new one.");
      return;
    }
    call<{ challenge: string; proofChallenge: string; rpId: string }>("POST", "/v1/web/link/challenge", {
      token,
    }).then(setCh, (e) =>
      setErr(
        e instanceof ApiError && e.code === "BAD_LINK"
          ? "This setup link has expired. Send /setup to the bot again for a new one."
          : message(e),
      ),
    );
  }, [token]);
  const create = async () => {
    if (!ch || !token) return;
    setState("busy");
    setErr(null);
    try {
      const registration = await passkeyCreate(ch.challenge, ch.rpId);
      // A second prompt: the new passkey signs once, which proves this device holds its private key.
      const proof = await passkeySign(ch.proofChallenge, registration.credentialId);
      await call("POST", "/v1/web/link", { token, registration, proof });
      setState("done");
    } catch (e) {
      setState("idle");
      setErr(
        e instanceof ApiError && e.code === "ALREADY_LINKED"
          ? "This chat account already has a passkey. Sign in with that one on your holdings page."
          : message(e),
      );
    }
  };
  return (
    <Shell>
      <h1>Set up your passkey</h1>
      <p>
        Your passkey is how you approve gifts and open the ones you receive. It stays on your phone or computer.
        Passround never asks for a password, a recovery phrase or a card number.
      </p>
      {err && <Banner kind="final">{err}</Banner>}
      {state === "done" ? (
        <Banner kind="success">
          Your passkey is ready. <a href="/me">See your holdings</a>
        </Banner>
      ) : (
        <button className="pr-btn" type="button" disabled={!ch || state === "busy"} onClick={() => void create()}>
          {state === "busy" ? "Creating…" : "Create your passkey"}
        </button>
      )}
    </Shell>
  );
}

// ------------------------------------------------------------------ holdings

export function HoldingsPage() {
  const [stocks, setStocks] = useState<Holding[] | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [needSignIn, setNeedSignIn] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [giving, setGiving] = useState<Holding | null>(null);
  const [copied, setCopied] = useState(false);
  const load = () => {
    setErr(null);
    call<{ account: string; stocks: Holding[] }>("GET", "/v1/web/holdings").then(
      (h) => {
        setNeedSignIn(false);
        setAccount(h.account);
        setStocks(h.stocks);
      },
      (e) => (e instanceof ApiError && e.status === 401 ? setNeedSignIn(true) : setErr(message(e))),
    );
  };
  useEffect(load, []);
  const doSignIn = async () => {
    setBusy(true);
    setErr(null);
    try {
      await signIn();
      load();
    } catch (e) {
      setErr(
        e instanceof ApiError && e.code === "NO_PASSKEY"
          ? "This passkey is not set up for Passround yet. Send /setup to the bot first."
          : message(e),
      );
    } finally {
      setBusy(false);
    }
  };
  if (needSignIn)
    return (
      <Shell>
        <h1>Your holdings</h1>
        <p>Sign in with the passkey you set up from your chat app.</p>
        {err && <Banner kind="final">{err}</Banner>}
        <button className="pr-btn" type="button" disabled={busy} onClick={() => void doSignIn()}>
          {busy ? "Signing in…" : "Sign in with your passkey"}
        </button>
      </Shell>
    );
  const held = stocks?.filter((s) => BigInt(s.balanceRaw) > 0n) ?? [];
  return (
    <Shell>
      <h1>Your holdings</h1>
      {err && (
        <Banner kind="final">
          {err}{" "}
          <button className="pr-btn pr-btn-quiet" type="button" onClick={load}>
            Try again
          </button>
        </Banner>
      )}
      {!stocks && !err && <p aria-busy="true">Loading your holdings…</p>}
      {stocks && held.length === 0 && (
        <Banner kind="info">Move a Base tokenized stock here from a wallet you control.</Banner>
      )}
      {held.length > 0 && (
        <ul className="pr-holdings">
          {held.map((s) => (
            <li key={s.address} className="pr-card">
              <span className="pr-chip">{s.symbol}</span>
              <span className="pr-amount">
                {shares(s.balanceRaw)} {s.symbol}
              </span>
              <button className="pr-btn" type="button" aria-label={`Give ${s.symbol}`} onClick={() => setGiving(s)}>
                Give
              </button>
            </li>
          ))}
        </ul>
      )}
      {account && (
        <section className="pr-card" aria-labelledby="pr-account-h">
          <h2 id="pr-account-h">Your account on Base</h2>
          <code className="pr-address">{account}</code>
          <button
            className="pr-btn pr-btn-quiet"
            type="button"
            onClick={() => void navigator.clipboard?.writeText(account).then(() => setCopied(true))}
          >
            {copied ? "Copied" : "Copy address"}
          </button>
          <QrCode text={account} label="QR code of your account address" />
          <p className="pr-privacy">Send only Base tokenized stocks to this address, on the Base network.</p>
        </section>
      )}
      {giving && <GiveSheet stock={giving} onClose={() => setGiving(null)} />}
      {account && <SenderGifts />}
      <Risk />
    </Shell>
  );
}

// ------------------------------------------------------------------ give sheet

function GiveSheet({ stock, onClose }: { stock: Holding; onClose: () => void }) {
  const id = useId();
  const [amount, setAmount] = useState("");
  const [slots, setSlots] = useState("1");
  const [note, setNote] = useState("");
  const [opens, setOpens] = useState("");
  const [days, setDays] = useState(7);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const total = rawShares(amount);
  const n = Number.parseInt(slots, 10);
  const slotsOk = Number.isInteger(n) && n >= 1 && n <= 50;
  const balance = BigInt(stock.balanceRaw);
  const tooMuch = total !== null && total > balance;
  const per = total !== null && slotsOk ? total / BigInt(n) : null;
  const rest = per !== null && total !== null ? total - per * BigInt(n) : 0n;
  const valid = total !== null && total > 0n && slotsOk && per !== null && per > 0n && !tooMuch;
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const body = {
        ticker: stock.symbol,
        shares: amount.trim(),
        slots: n,
        ...(note.trim() ? { message: note.trim() } : {}),
        ...(opens ? { notBefore: new Date(opens).toISOString() } : {}),
        expiresInDays: days,
      };
      setDraft(await call<Draft>("POST", "/v1/web/gifts", body));
    } catch (e) {
      setErr(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="pr-sheet" role="dialog" aria-modal="false" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>Give {stock.symbol}</h2>
      {draft ? (
        <>
          <Banner kind="success">Your gift link is ready. Approve it, then share the link.</Banner>
          <code className="pr-address">{draft.giftUrl}</code>
          <a className="pr-btn pr-btn-link" href={`/a/${draft.approvalId}`}>
            Approve with your passkey
          </a>
        </>
      ) : (
        <form
          className="pr-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) void submit();
          }}
        >
          <label htmlFor={`${id}-amt`}>Shares (you hold {shares(stock.balanceRaw)})</label>
          <input
            id={`${id}-amt`}
            className="pr-input"
            inputMode="decimal"
            autoComplete="off"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          <label htmlFor={`${id}-slots`}>Slots (people who can claim)</label>
          <input
            id={`${id}-slots`}
            className="pr-input"
            inputMode="numeric"
            value={slots}
            onChange={(e) => setSlots(e.target.value)}
          />
          <label htmlFor={`${id}-msg`}>Message (optional)</label>
          <input
            id={`${id}-msg`}
            className="pr-input"
            maxLength={140}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <p className="pr-privacy" aria-live="polite">
            {note.length}/140
          </p>
          <label htmlFor={`${id}-opens`}>Opens at (your local time, optional)</label>
          <input
            id={`${id}-opens`}
            className="pr-input"
            type="datetime-local"
            value={opens}
            onChange={(e) => setOpens(e.target.value)}
          />
          <label htmlFor={`${id}-days`}>Expires after</label>
          <select id={`${id}-days`} value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {Array.from({ length: 30 }, (_, i) => i + 1).map((d) => (
              <option key={d} value={d}>
                {d} {d === 1 ? "day" : "days"}
              </option>
            ))}
          </select>
          <div className="pr-preview" aria-live="polite">
            {tooMuch && (
              <p>
                You hold {shares(stock.balanceRaw)} {stock.symbol}.
              </p>
            )}
            {valid && per !== null && (
              <p>
                {n} {n === 1 ? "slot" : "slots"} of {shares(per.toString())} {stock.symbol}
                {rest > 0n && (
                  <>
                    <br />
                    {shares(rest.toString())} {stock.symbol} stays with you.
                  </>
                )}
              </p>
            )}
            <p className="pr-privacy">
              Anyone with the link can claim a slot. For a group or one person, use /give in the chat.
            </p>
          </div>
          {err && <Banner kind="final">{err}</Banner>}
          <button className="pr-btn" type="submit" disabled={!valid || busy}>
            {busy ? "Creating…" : "Create the gift link"}
          </button>
          <button className="pr-btn pr-btn-quiet" type="button" onClick={onClose}>
            Close
          </button>
        </form>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ the sender's gifts

const SLOT_TEXT: Record<string, string> = {
  OPEN: "open",
  CLAIMED: "claimed",
  REFUNDED: "returned to you",
};

function SenderGifts() {
  const [gifts, setGifts] = useState<SenderGift[] | null>(null);
  useEffect(() => {
    call<{ gifts: SenderGift[] }>("GET", "/v1/web/gifts").then(
      (r) => setGifts(r.gifts),
      () => setGifts([]),
    );
  }, []);
  if (!gifts || gifts.length === 0) return null;
  return (
    <section className="pr-card" aria-labelledby="pr-gifts-h">
      <h2 id="pr-gifts-h">Your gifts</h2>
      {gifts.map((g) => (
        <div key={g.giftCode} className="pr-gift-row">
          <a href={`/g/${g.giftCode}`} aria-label={`Open the ${g.symbol} gift`}>
            {shares(g.amountPerSlotRaw)} {g.symbol} per slot
          </a>
          <ul className="pr-list">
            {g.slots.map((s) => (
              <li key={s.slot}>
                Slot {s.slot + 1}: {SLOT_TEXT[s.state] ?? s.state.toLowerCase()}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
