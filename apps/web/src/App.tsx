// The app shell. /me is the signed-in dashboard. M00 keeps only the lifted sign-in, Home and activity parts;
// M07 rebuilds the app for gifts (holdings, give sheet, claim pages) in the Base theme.
import { AnimatePresence, motion, MotionConfig } from "motion/react";
import { Check, Copy, Home, LogOut, QrCode as QrIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { t, useLang } from "./i18n.ts";
import { Activity, clearActivityCache } from "./Activity.tsx";
import { Sheet } from "./Sheet.tsx";
import { Lamp } from "./Lamp.tsx";
import { api, ApiError, finishTelegramSignIn, usdcWhole, type Channel, type Me } from "./lib.ts";
import { ErrorScreen } from "./ErrorScreen.tsx";
import { QrCode } from "./QrCode.tsx";
import { Welcome } from "./Welcome.tsx";
import { BrandMark, CountUp } from "./visuals.tsx";
import { TurningBadge } from "./motifs.tsx";

export function App() {
  // DR-0037: a language change re-renders the whole app in the new language.
  const lang = useLang();
  return (
    <MotionConfig reducedMotion="user">
      <div className="grain" />
      <Lamp />
      <div key={lang} style={{ display: "contents" }}>
        {/* A page that crashes while drawing shows a way out instead of a blank screen. */}
        <ErrorScreen>
          <Dashboard />
        </ErrorScreen>
      </div>
    </MotionConfig>
  );
}

function Dashboard() {
  const [me, setMe] = useState<Me | null>(null);
  const [state, setState] = useState<"loading" | "out" | "in">("loading");
  const [toast, setToast] = useState("");
  // A failed first load (not "signed out"): shown on the loading screen with a way to try again.
  const [loadError, setLoadError] = useState("");
  // DR-0060: why a Telegram sign-in did not work, shown on the sign-in page.
  const [signInNotice, setSignInNotice] = useState("");
  const [receiving, setReceiving] = useState(false);

  const load = useCallback(async () => {
    try {
      setLoadError("");
      // DR-0060: back from Telegram's sign-in page, the signed result is in the address fragment.
      await finishTelegramSignIn().catch((e: Error) => setSignInNotice(e.message || "That sign-in did not work."));
      setMe(await api<Me>("GET", "/v1/me"));
      setState("in");
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        clearActivityCache();
        setState("out");
      } else {
        setToast((e as Error).message);
        setLoadError((e as Error).message || "Could not load your account.");
      }
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  async function logout() {
    await api("POST", "/v1/me/logout").catch(() => undefined);
    clearActivityCache();
    setMe(null);
    setState("out");
  }

  if (state === "loading")
    return (
      <div className="gate">
        <BrandMark size={44} />
        {loadError ? (
          <div role="alert" style={{ textAlign: "center", maxWidth: 320, marginTop: 16 }}>
            <p className="muted">Could not load your account. {loadError}</p>
            <button className="btn primary" onClick={() => void load()}>
              Try again
            </button>
          </div>
        ) : null}
      </div>
    );
  if (state === "out" || !me) return <Welcome onDone={() => void load()} notice={signInNotice} />;

  const channels = [...new Set(me.chats.map((c) => c.channel))] as Channel[];
  const name = me.displayName || me.username || `Account ${me.account.slice(0, 6)}…${me.account.slice(-4)}`;

  return (
    <motion.div className="shell" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.6 }}>
      <aside className="rail">
        <div className="rail-inner">
          <div className="brand">
            <BrandMark size={30} />
          </div>
          <button className="rail-item active" aria-label={t("nav.home")}>
            <Home size={20} />
          </button>
          <div className="rail-spacer" />
          <button className="rail-item" onClick={() => void logout()} aria-label={t("nav.signOut")}>
            <LogOut size={20} />
          </button>
        </div>
      </aside>
      <main className="main">
        <header className="pagebar">
          <TurningBadge />
          <div className="pagebar-text">
            <h1>{name}</h1>
            <div className="muted">
              <span className="live-dot" /> {me.network}
            </div>
          </div>
          <motion.button className="btn" whileTap={{ scale: 0.97 }} onClick={() => setReceiving(true)}>
            <QrIcon size={17} /> {t("home.receive")}
          </motion.button>
        </header>
        <div className="home-grid">
          <aside className="home-side">
            <div className="stats">
              {[
                [t("stat.sent"), usdcWhole(me.stats.sentMinor), 2],
                [t("stat.received"), usdcWhole(me.stats.receivedMinor), 2],
                [t("stat.payments"), me.stats.payments, 0],
              ].map(([k, v, d]) => (
                <div key={k as string} className="stat">
                  <div className="v">
                    <CountUp value={v as number} decimals={d as number} />
                  </div>
                  <div className="k">{k as string}</div>
                </div>
              ))}
            </div>
          </aside>
          <div className="home-main">
            <Activity channels={channels} refreshKey={0} />
          </div>
        </div>
      </main>

      {/* On a phone the side rail and the page-bar button are hidden; the tab bar carries the same actions. */}
      <nav className="tabbar" aria-label="Sections">
        <button className="active" aria-label={t("nav.home")}>
          <Home size={20} />
        </button>
        <button onClick={() => setReceiving(true)} aria-label={t("home.receive")}>
          <QrIcon size={20} />
        </button>
        <button onClick={() => void logout()} aria-label={t("nav.signOut")}>
          <LogOut size={20} />
        </button>
      </nav>

      <AnimatePresence>
        {receiving && (
          <Sheet title={t("home.receive")} onClose={() => setReceiving(false)}>
            <AccountAddress account={me.account} />
          </Sheet>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {toast && (
          <motion.div
            className="toast"
            initial={{ y: -30, x: "-50%", opacity: 0 }}
            animate={{ y: 0, x: "-50%", opacity: 1 }}
            exit={{ y: -30, x: "-50%", opacity: 0 }}
          >
            {toast}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

/** The account address with a QR code and a copy button (PRD US1 AC2 wording; M07 finishes this screen). */
function AccountAddress({ account }: { account: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="wallet-address">
      <div className="muted" style={{ fontSize: 13 }}>
        Send only Base tokenized stocks from a wallet you control.
      </div>
      <div className="qr">
        <QrCode text={account} size={150} />
      </div>
      <div className="field mono" style={{ overflowWrap: "anywhere" }}>
        {account}
      </div>
      <button
        className="btn"
        onClick={() => {
          void navigator.clipboard?.writeText(account);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? <Check size={16} /> : <Copy size={16} />} {copied ? "Copied" : "Copy address"}
      </button>
    </div>
  );
}
