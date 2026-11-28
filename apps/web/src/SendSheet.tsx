// The Send sheet. Type who (an Passround @username is looked up and shown as a verified chip; another app's name like
// @name.tg or a +country number is held until you release it, DR-0035) and how much on a keypad whose digits roll in;
// "Review and approve" creates one draft and opens the passkey approval page.
import { AnimatePresence, motion } from "motion/react";
import { ArrowRight, BadgeCheck, Clock, Delete, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api, ApiError } from "./lib.ts";
import { t } from "./i18n.ts";

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "del"];

export function SendSheet({ onClose, balance }: { onClose: () => void; balance: string }) {
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [who, setWho] = useState<{ username: string; displayName: string; walletShort: string; self: boolean } | null>(
    null,
  );
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  // DR-0035: after a held payment is created, what to tell the recipient, before going on to approve it.
  const [heldNext, setHeldNext] = useState<{ approveUrl: string; hint: string; recipient: string } | null>(null);
  const t0 = to.trim();
  const held =
    /^@[a-z0-9._]{1,40}\.(tg|dc|ig|x)$/i.test(t0) ||
    /^\+\d[\d-]{5,22}$/.test(t0) ||
    /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(t0); // DR-0051: an email address is held too

  // Look up @name.arc as the user types (debounced); a 0x address is shown as typed.
  useEffect(() => {
    setWho(null);
    const t = to.trim();
    if (!/^@?[a-z0-9._]{3,20}(\.arc|@arc)$/i.test(t) && !/^@[a-z0-9._]{3,20}$/i.test(t)) return;
    if (/\.(tg|dc|ig|x|wa)$/i.test(t)) return;
    const h = setTimeout(() => {
      void api<NonNullable<typeof who>>("GET", `/v1/me/recipient?to=${encodeURIComponent(t)}`).then(setWho, () =>
        setWho(null),
      );
    }, 350);
    return () => clearTimeout(h);
  }, [to]);

  useEffect(() => {
    // Escape closes; digits, "." and Backspace drive the keypad when no text field has focus.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return onClose();
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (/^[0-9.]$/.test(e.key)) press(e.key);
      else if (e.key === "Backspace") press("del");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function press(k: string) {
    setErr("");
    if (k === "del") return setAmount((a) => a.slice(0, -1));
    setAmount((a) => {
      const next = a === "0" && k !== "." ? k : a + k;
      return /^\d{0,9}(\.\d{0,6})?$/.test(next) && next !== "." ? next : a;
    });
  }

  async function send() {
    setErr("");
    if (!to.trim() || /^[0.]*$/.test(amount)) return setErr(t("send.enterWhoHow"));
    setBusy(true);
    try {
      const r = await api<{ approveUrl: string; held: boolean; connectHint: string | null; recipient: string }>(
        "POST",
        "/v1/me/send",
        {
          to: to.trim(),
          amount,
          note: note.trim(),
          requestId: crypto.randomUUID(),
        },
      );
      if (r.held && r.connectHint) {
        setHeldNext({ approveUrl: r.approveUrl, hint: r.connectHint, recipient: r.recipient });
        setBusy(false);
        return;
      }
      window.location.href = r.approveUrl;
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "Could not start the payment.");
      setBusy(false);
    }
  }

  const chars = (amount || "0").split("");
  return (
    <>
      <motion.div
        className="scrim"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        onClick={onClose}
      />
      <motion.div
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-label={t("send.title")}
        initial={{ y: "100%", x: "-50%", opacity: 0.6 }}
        animate={{ y: window.innerWidth > 820 ? "-50%" : 0, x: "-50%", opacity: 1 }}
        exit={{ y: "100%", x: "-50%", opacity: 0 }}
        transition={{ type: "spring", damping: 30, stiffness: 300 }}
      >
        <div className="grab" />
        <div className="card-top">
          <h2 style={{ margin: 0, fontFamily: "var(--display)", fontSize: 20 }}>{t("send.title")}</h2>
          <button className="btn ghost" style={{ height: 44, padding: "0 12px" }} onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="big-amount" aria-live="polite">
          <AnimatePresence mode="popLayout" initial={false}>
            {chars.map((c, i) => (
              <motion.span
                key={`${i}-${c}`}
                initial={{ y: 24, opacity: 0, filter: "blur(6px)" }}
                animate={{ y: 0, opacity: amount ? 1 : 0.35, filter: "blur(0px)" }}
                exit={{ y: -24, opacity: 0, filter: "blur(6px)" }}
                transition={{ type: "spring", stiffness: 420, damping: 28 }}
              >
                {c}
              </motion.span>
            ))}
          </AnimatePresence>
          <small>USDC</small>
        </div>
        <div className="muted" style={{ textAlign: "center", fontSize: 13 }}>
          {t("send.balanceLine", { bal: balance })}
        </div>

        <label className="label" htmlFor="send-to">
          {t("send.to")}
        </label>
        <input
          id="send-to"
          className="field"
          placeholder="@name, @name.tg, +91…, email or 0x…"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
        {held && !heldNext ? (
          <div className="muted" style={{ fontSize: 12.5, marginTop: 6, display: "flex", gap: 6 }}>
            <Clock size={15} aria-hidden="true" style={{ flex: "none", marginTop: 1 }} />
            <span>{t("send.heldNote")}</span>
          </div>
        ) : null}
        {heldNext ? (
          <div className="trust-found" role="status" style={{ marginTop: 10 }}>
            <b>{t("send.heldFor", { who: heldNext.recipient })}</b>
            <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
              {heldNext.hint}
            </div>
          </div>
        ) : null}
        <AnimatePresence>
          {who && (
            <motion.div
              className="verified"
              initial={{ opacity: 0, y: -6, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0 }}
            >
              <motion.span
                initial={{ scale: 0, rotate: -40 }}
                animate={{ scale: 1, rotate: 0 }}
                transition={{ type: "spring" }}
              >
                <BadgeCheck size={20} style={{ color: "var(--in)" }} />
              </motion.span>
              <span>
                <b>{who.displayName || who.username}</b>{" "}
                <span className="muted">
                  {who.username} · {who.walletShort}
                </span>
              </span>
            </motion.div>
          )}
        </AnimatePresence>

        <div className="keypad">
          {KEYS.map((k) => (
            <motion.button
              key={k}
              className="key"
              whileTap={{ scale: 0.9, backgroundColor: "var(--accent-soft)" }}
              onClick={() => press(k)}
              aria-label={k === "del" ? "Delete" : k}
            >
              {k === "del" ? <Delete size={20} style={{ verticalAlign: "-4px" }} /> : k}
            </motion.button>
          ))}
        </div>

        <label className="label" htmlFor="send-note">
          Note (optional)
        </label>
        <input
          id="send-note"
          className="field"
          placeholder="Lunch, rent, thanks…"
          maxLength={140}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        {who?.self && <div className="err">That is your own wallet.</div>}
        {err && <div className="err">{err}</div>}

        <motion.button
          className="btn primary"
          style={{ width: "100%", marginTop: 20, height: 54 }}
          whileTap={{ scale: 0.98 }}
          disabled={busy || !!who?.self}
          // Once the held payment exists, the button opens its approval: pressing it again never makes a second one.
          onClick={heldNext ? () => (window.location.href = heldNext.approveUrl) : send}
        >
          {busy ? "…" : t("send.review")} <ArrowRight size={18} />
        </motion.button>
        <div className="fine" style={{ textAlign: "center" }}>
          Next you check every detail and approve with your passkey. Nothing moves before that.
        </div>
      </motion.div>
    </>
  );
}
