// DR-0031: the signed-out welcome. The Arch A tile glows, then opens into a cut-corner glass card with two faces:
// "Welcome back" (sign in with a passkey) and "Create your wallet" (a new passkey wallet, then a username). A device
// that has signed in before opens on "Welcome back". The page lists no official accounts (DR-0049).
// DR-0049: before the mainnet launch the card opens on "Coming soon"; signing in is one small link away.
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  ArrowLeft,
  ArrowRight,
  Bell,
  BookOpen,
  Check,
  Fingerprint,
  KeyRound,
  Mail,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import {
  claimUsername,
  createWalletWithPasskey,
  emailSignInStart,
  emailSignInVerify,
  joinWaitlist,
  knownDevice,
  signInOptions,
  signInWithPasskey,
  siteComingSoon,
  takeSignInResult,
  startTelegramSignIn,
  walletSetupOpen,
  type SignInOptions,
} from "./lib.ts";
import { t } from "./i18n.ts";
import { BrandMark, BUBBLE_PATH } from "./visuals.tsx";
import { Showcase } from "./motifs.tsx";

type Face = "soon" | "signin" | "email" | "create" | "username" | "done";
const HANDLE = /^[a-z0-9](?:[a-z0-9._]{1,18})[a-z0-9]$/;

const errorText = (e: unknown, cancelled: string) =>
  (e as { name?: string }).name === "NotAllowedError" ? cancelled : (e as Error).message || "Something went wrong.";

/** DR-0056: the website is open as a testnet beta until the mainnet launch. */
const BETA_NOTE = "Testnet beta on Base: test USDC only, no real money.";

export function Welcome({ onDone, notice = "" }: { onDone: () => void; notice?: string }) {
  const reduce = useReducedMotion();
  // DR-0060: other ways to sign in (view and start only), and what came back from one.
  const [result] = useState(() => notice || takeSignInResult());
  const [opts, setOpts] = useState<SignInOptions | null>(null);
  const [mailTo, setMailTo] = useState("");
  const [codeSentTo, setCodeSentTo] = useState("");
  const [code, setCode] = useState("");
  const [timerDone, setTimerDone] = useState(!!reduce); // the tile has had its moment
  const [soon, setSoon] = useState<boolean | null>(null); // DR-0049, null until the server answers
  const [face, setFace] = useState<Face>(knownDevice() ? "signin" : "create");
  const [canCreate, setCanCreate] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(result);
  const [name, setName] = useState("");
  const [claimed, setClaimed] = useState("");
  // DR-0050: the launch waitlist on the "Coming soon" face.
  const [email, setEmail] = useState("");
  const [consent, setConsent] = useState(false);
  const [joined, setJoined] = useState(false);

  useEffect(() => {
    // The floating theme lamp stays hidden on this page (the same flag the old gate used).
    document.documentElement.dataset.gate = "welcome";
    void Promise.all([walletSetupOpen(), siteComingSoon(), signInOptions()]).then(([ok, comingSoon, o]) => {
      setCanCreate(ok && !comingSoon);
      setSoon(comingSoon);
      setOpts(o);
      // Back from a sign-in that did not work: stay on the sign-in face, with the reason shown.
      if (result) setFace("signin");
      else if (comingSoon) setFace("soon");
      else if (!ok) setFace("signin");
    });
    const t = window.setTimeout(() => setTimerDone(true), reduce ? 0 : 900);
    return () => {
      window.clearTimeout(t);
      delete document.documentElement.dataset.gate;
    };
  }, [reduce]);

  // The card opens once the tile has shown and the site has said whether it is "Coming soon", so it never flips.
  const open = timerDone && soon !== null;

  const go = (f: Face) => {
    setErr("");
    setFace(f);
  };

  async function signIn() {
    setBusy(true);
    setErr("");
    try {
      await signInWithPasskey();
      onDone();
    } catch (e) {
      setErr(errorText(e, "Sign-in was cancelled."));
      setBusy(false);
    }
  }

  async function sendCode(ev: FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setErr("");
    try {
      setCodeSentTo((await emailSignInStart(mailTo.trim())).to);
    } catch (e) {
      setErr((e as Error).message || "Could not send a code. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function checkCode(ev: FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setErr("");
    try {
      await emailSignInVerify(mailTo.trim(), code.trim());
      onDone();
    } catch (e) {
      setErr((e as Error).message || "That code did not work.");
      setBusy(false);
    }
  }

  const others = opts && (opts.telegram || opts.x || opts.discord || opts.email) ? opts : null;

  async function create() {
    setBusy(true);
    setErr("");
    try {
      await createWalletWithPasskey();
      setBusy(false);
      go("username");
    } catch (e) {
      setErr(errorText(e, "Creating the passkey was cancelled."));
      setBusy(false);
    }
  }

  async function join(ev: FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setErr("");
    try {
      await joinWaitlist(email.trim());
      setJoined(true);
    } catch (e) {
      setErr((e as Error).message || "Could not add you to the list. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function claim(ev: FormEvent) {
    ev.preventDefault();
    const handle = name
      .trim()
      .toLowerCase()
      .replace(/^@/, "")
      .replace(/\.arc$/, "");
    if (!HANDLE.test(handle)) {
      setErr("Use 3 to 20 letters, digits, '.' or '_', starting and ending with a letter or digit.");
      return;
    }
    setBusy(true);
    setErr("");
    try {
      setClaimed(await claimUsername(handle));
      setBusy(false);
      go("done");
      window.setTimeout(onDone, reduce ? 0 : 1100);
    } catch (e) {
      setErr(errorText(e, "Claiming the username was cancelled."));
      setBusy(false);
    }
  }

  const flip = reduce
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 } }
    : {
        initial: { opacity: 0, rotateY: -70 },
        animate: { opacity: 1, rotateY: 0 },
        exit: { opacity: 0, rotateY: 70 },
      };

  return (
    <main className="welcome">
      <div className="welcome-bg" aria-hidden="true">
        <svg className="welcome-arch a" viewBox="0 0 64 64">
          <path d={BUBBLE_PATH} />
          <path d="M20 19h24M32 19v17" />
          <circle cx="32" cy="44" r="4" />
        </svg>
        <svg className="welcome-arch b" viewBox="0 0 64 64">
          <path d={BUBBLE_PATH} />
          <path d="M20 19h24M32 19v17" />
          <circle cx="32" cy="44" r="4" />
        </svg>
        <div className="welcome-glow" />
      </div>

      <div className="welcome-stage">
        <AnimatePresence>
          {!open && (
            <motion.div
              key="tile"
              className="welcome-tile"
              initial={{ opacity: 0, scale: 0.6 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 1.6 }}
              transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
            >
              <BrandMark size={84} />
            </motion.div>
          )}
        </AnimatePresence>

        {/* The live demo next to the card (above it on a phone). */}
        {open && <Showcase />}
        {open && (
          <motion.section
            className="welcome-card"
            aria-label={face === "soon" ? "Passround is coming soon" : "Passround sign in"}
            initial={reduce ? false : { opacity: 0, scale: 0.2 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ type: "spring", stiffness: 170, damping: 20 }}
          >
            {/* The frosted panel is clipped to the cut corners; the flaps sit in the cuts, outside the clip. */}
            <div className="welcome-glass" aria-hidden="true" />
            <motion.span
              className="welcome-flap tl"
              aria-hidden="true"
              initial={reduce ? false : { scale: 0 }}
              animate={{ scale: 1 }}
              transition={{ delay: 0.35, type: "spring", stiffness: 260, damping: 16 }}
            />
            <motion.span
              className="welcome-flap br"
              aria-hidden="true"
              initial={reduce ? false : { scale: 0 }}
              animate={{ scale: 1 }}
              transition={{ delay: 0.45, type: "spring", stiffness: 260, damping: 16 }}
            />

            <div className="welcome-brand">
              <BrandMark size={34} />
              <span>Passround</span>
            </div>

            <div className="welcome-faces">
              <AnimatePresence mode="wait">
                <motion.div
                  key={face}
                  className="welcome-face"
                  {...flip}
                  transition={{ duration: reduce ? 0 : 0.28, ease: [0.22, 1, 0.36, 1] }}
                >
                  {face === "soon" && (
                    <>
                      <h1>
                        Coming <span className="accent">soon</span>
                      </h1>
                      <p className="welcome-sub">
                        Pay anyone in the chat apps you already use: Telegram, WhatsApp, Discord, Slack, Instagram and
                        Messenger. Send USDC to @name.arc and approve every payment with your passkey.
                      </p>
                      <p className="welcome-note">
                        We are finishing the build and a security audit, then going live on Base mainnet.
                      </p>
                      {joined ? (
                        <p className="welcome-joined" role="status">
                          <Check size={16} /> You are on the list. We will email you once, when Passround launches.
                        </p>
                      ) : (
                        <form className="welcome-waitlist" onSubmit={join}>
                          <label className="welcome-field">
                            <span className="sr-only">Email address</span>
                            <input
                              type="email"
                              value={email}
                              onChange={(e) => setEmail(e.target.value)}
                              placeholder="you@example.com"
                              autoComplete="email"
                              maxLength={254}
                              required
                              aria-describedby="welcome-err"
                            />
                          </label>
                          <label className="welcome-consent">
                            <input
                              type="checkbox"
                              checked={consent}
                              onChange={(e) => setConsent(e.target.checked)}
                              required
                            />
                            <span>
                              Email me once when Passround launches. We keep only this address, encrypted, and delete it
                              within a year.
                            </span>
                          </label>
                          <button
                            className="btn primary welcome-cta"
                            type="submit"
                            disabled={busy || !email.trim() || !consent}
                          >
                            <Bell size={18} /> {busy ? "Adding you…" : "Notify me at launch"}
                          </button>
                        </form>
                      )}
                      <p className="welcome-switch">
                        Already have a wallet?{" "}
                        <button className="welcome-link" onClick={() => go("signin")}>
                          Sign in <ArrowRight size={14} />
                        </button>
                      </p>
                    </>
                  )}

                  {face === "signin" && (
                    <>
                      <h1>
                        Welcome <span className="accent">back</span>
                      </h1>
                      <p className="welcome-sub">
                        Sign in with the passkey of your Passround wallet. No password, no email.
                      </p>
                      <button className="btn primary welcome-cta" onClick={signIn} disabled={busy}>
                        <Fingerprint size={19} /> {busy ? t("welcome.waiting") : t("welcome.signIn")}
                      </button>
                      {/* DR-0071: what to do where this device has no passkey. */}
                      <p className="welcome-note welcome-nopasskey">
                        {typeof window !== "undefined" && !window.PublicKeyCredential
                          ? "This browser cannot use passkeys. Open passround.example in Chrome or Safari, or on the phone that has your passkey."
                          : "No passkey on this computer? Choose “Use a phone or tablet” in the passkey window and scan its code with your phone."}
                      </p>
                      {others && (
                        <div className="welcome-alt" aria-label="Other ways to sign in">
                          <p className="welcome-or">or view your wallet with</p>
                          <div className="welcome-alt-row">
                            {others.telegram && (
                              <button
                                type="button"
                                className="btn welcome-alt-btn"
                                onClick={() =>
                                  void startTelegramSignIn(others.telegram!.botId).catch((e: Error) =>
                                    setErr(e.message || "Telegram sign-in could not start. Try again."),
                                  )
                                }
                              >
                                Telegram
                              </button>
                            )}
                            {others.x && (
                              <a className="btn welcome-alt-btn" href="/v1/me/sign-in/x/start">
                                X
                              </a>
                            )}
                            {others.discord && (
                              <a className="btn welcome-alt-btn" href="/v1/me/sign-in/discord/start">
                                Discord
                              </a>
                            )}
                            {others.email && (
                              <button className="btn welcome-alt-btn" onClick={() => go("email")}>
                                <Mail size={16} /> Email
                              </button>
                            )}
                          </div>
                          <p className="welcome-note">
                            Only an account already linked to your wallet works. Payments still need your passkey.
                          </p>
                        </div>
                      )}
                      {!soon && <p className="welcome-note">{BETA_NOTE}</p>}
                      {canCreate && (
                        <p className="welcome-switch">
                          New to Passround?{" "}
                          <button className="welcome-link" onClick={() => go("create")}>
                            Create a wallet <ArrowRight size={14} />
                          </button>
                        </p>
                      )}
                      {soon && (
                        <p className="welcome-switch">
                          <button className="welcome-link" onClick={() => go("soon")}>
                            <ArrowLeft size={14} /> Back
                          </button>
                        </p>
                      )}
                    </>
                  )}

                  {face === "email" && (
                    <form onSubmit={codeSentTo ? checkCode : sendCode}>
                      <h1>
                        Sign in with <span className="accent">email</span>
                      </h1>
                      <p className="welcome-sub">
                        {codeSentTo
                          ? `If ${codeSentTo} is linked to a Passround wallet, a 6-digit code is on its way. It works for 10 minutes.`
                          : "Use the email you linked in your profile. We send a 6-digit code to it."}
                      </p>
                      {codeSentTo ? (
                        <label className="welcome-field">
                          <span className="sr-only">Code</span>
                          <input
                            value={code}
                            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                            placeholder="123456"
                            inputMode="numeric"
                            autoComplete="one-time-code"
                            maxLength={6}
                            aria-describedby="welcome-err"
                          />
                        </label>
                      ) : (
                        <label className="welcome-field">
                          <span className="sr-only">Email address</span>
                          <input
                            type="email"
                            value={mailTo}
                            onChange={(e) => setMailTo(e.target.value)}
                            placeholder="you@gmail.com"
                            autoComplete="email"
                            maxLength={254}
                            required
                            aria-describedby="welcome-err"
                          />
                        </label>
                      )}
                      <button
                        className="btn primary welcome-cta"
                        type="submit"
                        disabled={busy || (codeSentTo ? code.length !== 6 : !mailTo.trim())}
                      >
                        <Mail size={18} /> {busy ? t("welcome.waiting") : codeSentTo ? "Sign in" : "Send code"}
                      </button>
                      <p className="welcome-note">
                        This lets you look and start payments. Paying still needs your passkey.
                      </p>
                      <p className="welcome-switch">
                        <button
                          type="button"
                          className="welcome-link"
                          onClick={() => {
                            setCodeSentTo("");
                            setCode("");
                            go("signin");
                          }}
                        >
                          <ArrowLeft size={14} /> Back
                        </button>
                      </p>
                    </form>
                  )}

                  {face === "create" && (
                    <>
                      <h1>
                        Create your <span className="accent">wallet</span>
                      </h1>
                      <p className="welcome-sub">
                        A passkey wallet on Base, made on this device. Your passkey never leaves it, and you approve
                        every payment with it.
                      </p>
                      <button className="btn primary welcome-cta" onClick={create} disabled={busy}>
                        <KeyRound size={19} /> {busy ? t("welcome.waiting") : t("welcome.create")}
                      </button>
                      <p className="welcome-note">{BETA_NOTE}</p>
                      <p className="welcome-switch">
                        Have a wallet?{" "}
                        <button className="welcome-link" onClick={() => go("signin")}>
                          Sign in <ArrowRight size={14} />
                        </button>
                      </p>
                    </>
                  )}

                  {face === "username" && (
                    <form onSubmit={claim}>
                      <h1>
                        Pick your <span className="accent">name</span>
                      </h1>
                      <p className="welcome-sub">
                        Your wallet is ready. A username lets people pay you as @name.arc in any chat app.
                      </p>
                      <label className="welcome-field">
                        <span className="sr-only">Username</span>
                        <span className="welcome-at">@</span>
                        <input
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          placeholder="yourname"
                          autoComplete="off"
                          autoCapitalize="none"
                          spellCheck={false}
                          maxLength={24}
                          aria-describedby="welcome-err"
                        />
                        <span className="welcome-suffix">.arc</span>
                      </label>
                      <button className="btn primary welcome-cta" type="submit" disabled={busy || !name.trim()}>
                        <Sparkles size={18} /> {busy ? "Approve with your passkey…" : "Claim with passkey"}
                      </button>
                      <p className="welcome-switch">
                        <button type="button" className="welcome-link" onClick={onDone}>
                          Skip for now <ArrowRight size={14} />
                        </button>
                      </p>
                    </form>
                  )}

                  {face === "done" && (
                    <div className="welcome-done">
                      <span className="welcome-check">
                        <Check size={26} />
                      </span>
                      <h1>{claimed || t("welcome.youreIn")}</h1>
                      <p className="welcome-sub">{t("welcome.opening")}</p>
                    </div>
                  )}
                </motion.div>
              </AnimatePresence>
            </div>

            <p className="welcome-err" id="welcome-err" role="alert" aria-live="polite">
              {err}
            </p>
            <p className="welcome-fine">
              <ShieldCheck size={14} /> Approve pages are only ever on {location.host}.
            </p>
            {/* DR-0062: the guide, for anyone deciding whether to make a wallet. */}
            <a className="welcome-docs" href="/docs">
              <BookOpen size={16} /> How Passround works
            </a>
          </motion.section>
        )}
      </div>
    </main>
  );
}
