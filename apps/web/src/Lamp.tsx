// The theme switch: a pendant lamp hanging from the top edge. Pull its cord (click, tap, Enter or Space) and the
// lights come on (light mode) or go off (dark mode). The bulb glows only while the light is on.
import { motion, useAnimationControls, useReducedMotion } from "motion/react";
import { useRef, useState } from "react";
import { useTheme } from "./theme.ts";

export function Lamp() {
  const [theme, toggle] = useTheme();
  const cord = useAnimationControls();
  const reduce = useReducedMotion();
  const [hint, setHint] = useState(false);
  const bulb = useRef<SVGCircleElement>(null);
  const on = theme === "light";

  async function pull() {
    if (!reduce) await cord.start({ y: 16, transition: { duration: 0.12, ease: "easeOut" } });
    // The light comes from (or goes back into) the bulb.
    const b = bulb.current?.getBoundingClientRect();
    toggle(b ? { x: b.left + b.width / 2, y: b.top + b.height / 2 } : undefined);
    if (!reduce) void cord.start({ y: 0, transition: { type: "spring", stiffness: 520, damping: 9 } });
  }

  return (
    <button
      className="lamp"
      onClick={pull}
      onPointerEnter={() => setHint(true)}
      onPointerLeave={() => setHint(false)}
      aria-label={on ? "Switch to dark mode" : "Switch to light mode"}
      aria-pressed={on}
      title={on ? "Lights off" : "Lights on"}
    >
      <motion.svg
        width="56"
        height="100"
        viewBox="0 0 56 100"
        aria-hidden="true"
        style={{ originX: "28px", originY: 0 }}
        animate={reduce ? undefined : { rotate: [0, 1.6, 0, -1.6, 0] }}
        transition={{ duration: 6, repeat: Infinity, ease: "easeInOut" }}
      >
        {/* light falling from the bulb */}
        <motion.path
          d="M14 52 L-6 100 L62 100 L42 52 Z"
          initial={false}
          animate={{ opacity: on ? 0.16 : 0 }}
          style={{ fill: "var(--accent)" }}
        />
        {/* wire and shade */}
        <line x1="28" y1="0" x2="28" y2="34" strokeWidth="1.6" style={{ stroke: "var(--dim)" }} />
        <path d="M12 52 Q12 34 28 34 Q44 34 44 52 Z" style={{ fill: "var(--text)" }} />
        <rect x="11" y="51" width="34" height="3" rx="1.5" style={{ fill: "var(--text)" }} />
        {/* bulb */}
        <motion.circle
          ref={bulb}
          cx="28"
          cy="57"
          r="5"
          initial={false}
          animate={{ scale: on ? 1 : 0.85 }}
          style={{ fill: on ? "var(--accent)" : "var(--surface-3)" }}
        />
        {/* pull cord */}
        <motion.g animate={cord}>
          <line x1="40" y1="52" x2="40" y2="78" strokeWidth="1.4" style={{ stroke: "var(--dim)" }} />
          <circle cx="40" cy="81" r="3.6" style={{ fill: "var(--accent)" }} />
        </motion.g>
      </motion.svg>
      {hint && <span className="lamp-tip">{on ? "Pull for dark" : "Pull for light"}</span>}
    </button>
  );
}
