// The payment motif shared with the Telegram Mini App pages: you → who you pay, a coin on its way, and a short burst of
// paper once it is paid. Display only: it shows the state the server reported and never decides one.
import { useEffect, useRef, useState } from "react";

type FlowState = "OPEN" | "PROCESSING" | "PAID" | "EXPIRED";

/** A burst of paper in the page's colours; nothing with reduced motion (CSS). */
function Confetti() {
  const [bits] = useState(() =>
    Array.from({ length: 34 }, (_, i) => {
      const side = i % 2 ? 1 : -1;
      return {
        "--x": `${side * (30 + Math.random() * 170)}px`,
        "--u": `${60 + Math.random() * 110}px`,
        "--y": `${260 + Math.random() * 420}px`,
        "--r": `${Math.random() * 720 - 360}deg`,
        "--d": `${Math.random() * 180}ms`,
      } as React.CSSProperties;
    }),
  );
  return (
    <div className="confetti" aria-hidden>
      {bits.map((s, i) => (
        <i key={i} style={s} />
      ))}
    </div>
  );
}

/** You → `to`: the coin glides while open, hurries while processing, lands (with a check and paper) once paid. */
export function PayFlow({ to, state }: { to: string; state: FlowState }) {
  const [burst, setBurst] = useState(false);
  const was = useRef(state);
  useEffect(() => {
    // Paper only when the payment becomes paid while the page is open, not when an old paid checkout is reopened.
    if (state === "PAID" && was.current !== "PAID") {
      setBurst(true);
      const t = setTimeout(() => setBurst(false), 2600);
      was.current = state;
      return () => clearTimeout(t);
    }
    was.current = state;
  }, [state]);
  if (state === "EXPIRED") return null;
  const cls = state === "PAID" ? " done" : state === "PROCESSING" ? " go" : "";
  return (
    <div className={`payflow${cls}`} aria-hidden>
      <div className="who">
        <b>Y</b>
        <span>You</span>
      </div>
      <div className="lane">
        <i className="coin" />
      </div>
      <div className="who to">
        <b>{(to.replace(/^@/, "").charAt(0) || "?").toUpperCase()}</b>
        <span>{to}</span>
      </div>
      {burst && <Confetti />}
    </div>
  );
}

/** The slowly turning badge of the Mini App's hero card (display only; still with reduced motion). */
export function TurningBadge() {
  return (
    <svg className="turning-badge" viewBox="0 0 100 100" aria-hidden>
      <defs>
        <path id="turning-badge-path" d="M50 50m-38 0a38 38 0 1 1 76 0a38 38 0 1 1-76 0" />
      </defs>
      <text>
        <textPath href="#turning-badge-path" textLength="236">
          PASSROUND · PASSKEY · STOCKS ON BASE ·
        </textPath>
      </text>
      <circle className="core" cx="50" cy="50" r="17" />
      <path className="star" d="M50 39l2.6 8.4L61 50l-8.4 2.6L50 61l-2.6-8.4L39 50l8.4-2.6Z" />
    </svg>
  );
}

/**
 * The front door's live demo, on a loop: a chat message, Passround's card with its passkey button, the coin on its way,
 * and "Paid". Decorative (the words next to it say the same), so it is hidden from screen readers.
 */
export function Showcase() {
  return (
    <div className="showcase" aria-hidden>
      <TurningBadge />
      <p className="sc-kicker">Pay anyone in chat</p>
      <div className="sc-chat">
        <div className="sc-msg me">pay @alex.arc 5</div>
        <div className="sc-msg bot">
          <b>5 USDC to @alex.arc</b>
          <span className="sc-btn">Approve with passkey</span>
        </div>
      </div>
      <div className="payflow sc-flow">
        <div className="who">
          <b>Y</b>
          <span>You</span>
        </div>
        <div className="lane">
          <i className="coin" />
        </div>
        <div className="who to">
          <b>A</b>
          <span>@alex.arc</span>
        </div>
      </div>
      <p className="sc-done">
        <span>✓</span> Paid · settled on Base
      </p>
    </div>
  );
}
