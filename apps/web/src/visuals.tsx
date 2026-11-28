// Brand visuals: the Passround mark, the generated avatar and its chat-coloured ring, the cover, count-up numbers and a
// small pixel sprite for empty states. Colours come from the theme tokens, so both light and dark mode work.
import { animate, motion, useInView, useMotionValue, useReducedMotion, useTransform } from "motion/react";
import { useEffect, useMemo, useRef } from "react";
import { CHANNEL_COLOR, seedOf, type Channel } from "./lib.ts";
import { EDITIONS, useEdition } from "./theme.ts";

/** DR-0043: the Passround chat bubble (tail at the bottom left), shared by the mark, the favicon and the QR centre. */
export const BUBBLE_PATH =
  "M14 6h36a10 10 0 0 1 10 10v26a10 10 0 0 1-10 10H26l-10 8v-8h-2A10 10 0 0 1 4 42V16A10 10 0 0 1 14 6z";

/**
 * The Passround mark (brand kit, docs/brand): a "T" with a coin for its foot, inside a chat bubble, so it reads as
 * "pay inside the chat". Small sizes draw heavier strokes so the T stays clear. `lit={false}` dims it.
 */
export function BrandMark({ size = 30, lit = true }: { size?: number; lit?: boolean }) {
  const small = size <= 20;
  const w = small ? 8 : 6;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <path d={BUBBLE_PATH} style={{ fill: "var(--accent)" }} opacity={lit ? 1 : 0.35} />
      <motion.path
        d="M20 19h24M32 19v17"
        fill="none"
        strokeWidth={w}
        strokeLinecap="round"
        style={{ stroke: "var(--mark-ink, var(--accent-ink))" }}
        initial={{ pathLength: 0 }}
        animate={{ pathLength: 1 }}
        transition={{ duration: 0.9, ease: [0.22, 1, 0.36, 1] }}
      />
      <circle cx="32" cy="44" r={small ? 5 : 4} style={{ fill: "var(--mark-ink, var(--accent-ink))" }} />
    </svg>
  );
}

// The avatar draws from a small palette of theme tokens; what makes each wallet unique is the geometry.
const AVATAR_TONES = ["var(--accent)", "var(--text)", "var(--in)", "var(--warn)", "var(--muted)"];

/** A unique, deterministic avatar from the wallet address: concentric arcs whose angles come from the address. */
export function Avatar({ seed, size = 122, src }: { seed: string; size?: number; src?: string | null }) {
  if (src) return <img className="avatar-img" src={src} alt="" width={size} height={size} />;
  return <GeneratedAvatar seed={seed} size={size} />;
}

function GeneratedAvatar({ seed, size }: { seed: string; size: number }) {
  const arcs = useMemo(() => {
    let s = seedOf(seed);
    const rnd = () => {
      s = Math.imul(s ^ (s >>> 15), 2246822519) ^ Math.imul(s ^ (s >>> 13), 3266489917);
      return ((s >>> 0) % 10_000) / 10_000;
    };
    const first = Math.floor(rnd() * AVATAR_TONES.length);
    return Array.from({ length: 5 }, (_, i) => ({
      r: 16 + i * 9.5,
      start: rnd() * 360,
      sweep: 110 + rnd() * 170,
      w: i === 4 ? 7 : 3.5 + rnd() * 3,
      tone: i === 4 ? "var(--accent)" : AVATAR_TONES[(first + i) % AVATAR_TONES.length]!,
    }));
  }, [seed]);
  const arcPath = (r: number, start: number, sweep: number) => {
    const a0 = ((start - 90) * Math.PI) / 180;
    const a1 = ((start + sweep - 90) * Math.PI) / 180;
    const p = (a: number) => `${60 + r * Math.cos(a)} ${60 + r * Math.sin(a)}`;
    return `M${p(a0)} A${r} ${r} 0 ${sweep > 180 ? 1 : 0} 1 ${p(a1)}`;
  };
  return (
    <svg width={size} height={size} viewBox="0 0 120 120" aria-hidden="true">
      <rect width="120" height="120" style={{ fill: "var(--surface-2)" }} />
      {arcs.map((a, i) => (
        <motion.path
          key={i}
          d={arcPath(a.r, a.start, a.sweep)}
          fill="none"
          strokeWidth={a.w}
          strokeLinecap="round"
          style={{ stroke: a.tone }}
          initial={{ pathLength: 0, opacity: 0 }}
          animate={{ pathLength: 1, opacity: 1 }}
          transition={{ duration: 1.2, delay: 0.12 * i, ease: [0.22, 1, 0.36, 1] }}
        />
      ))}
      <circle cx="60" cy="60" r="6.5" style={{ fill: "var(--accent)" }} />
    </svg>
  );
}

/** A still ring split into one segment per linked chat app, in that app's brand colour. */
export function ChatRing({ channels, size = 146 }: { channels: Channel[]; size?: number }) {
  const list: Channel[] = channels.length ? channels : ["WEB"];
  const r = 70;
  const c = 2 * Math.PI * r;
  const gap = list.length > 1 ? 12 : 0;
  const seg = c / list.length - gap;
  return (
    <svg className="avatar-ring" width={size} height={size} viewBox="0 0 148 148" aria-hidden="true">
      {list.map((ch, i) => (
        <motion.circle
          key={ch}
          cx="74"
          cy="74"
          r={r}
          fill="none"
          strokeWidth="3.5"
          strokeLinecap="round"
          strokeDasharray={`${seg} ${c - seg}`}
          strokeDashoffset={-i * (seg + gap)}
          style={{ stroke: channels.length ? CHANNEL_COLOR[ch] : "var(--accent)" }}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 0.3 + i * 0.12 }}
        />
      ))}
    </svg>
  );
}

/**
 * The cover. With a banner it shows the banner; without one it draws the house pattern: concentric rings, a giant
 * faint word (the username), a circular badge and a few "callout" pills, as on a product page. Nothing turns.
 */
export function Cover({
  tag,
  word = "",
  bannerUrl,
  callouts = [],
  footer,
}: {
  tag: React.ReactNode;
  word?: string;
  bannerUrl?: string | null;
  callouts?: React.ReactNode[];
  footer?: React.ReactNode;
}) {
  return (
    <div className={`cover ${bannerUrl ? "has-img" : ""}`}>
      {bannerUrl ? (
        <img className="cover-img" src={bannerUrl} alt="" />
      ) : (
        <>
          <div className="cover-grid" />
          <svg className="cover-rings" viewBox="0 0 1000 400" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
            {[120, 210, 300, 390].map((r, i) => (
              <motion.circle
                key={r}
                cx="500"
                cy="330"
                r={r}
                fill="none"
                strokeWidth="1"
                style={{ stroke: "var(--line-2)" }}
                initial={{ pathLength: 0 }}
                animate={{ pathLength: 1 }}
                transition={{ duration: 1.6, delay: 0.1 * i, ease: [0.22, 1, 0.36, 1] }}
              />
            ))}
          </svg>
          {word && (
            <motion.div
              className="cover-word"
              initial={{ opacity: 0, y: 30, x: "-50%" }}
              animate={{ opacity: 0.07, y: 0, x: "-50%" }}
              transition={{ duration: 1, ease: [0.22, 1, 0.36, 1] }}
              aria-hidden="true"
            >
              {word}
            </motion.div>
          )}
          <svg className="badge" viewBox="0 0 120 120" aria-hidden="true">
            <defs>
              <path id="badge-c" d="M60 60 m-44 0 a44 44 0 1 1 88 0 a44 44 0 1 1 -88 0" />
            </defs>
            <text style={{ fill: "var(--text)" }} fontSize="10.5" fontWeight="700" letterSpacing="2.6">
              <textPath href="#badge-c">PASSROUND · WALLET · 2026 · ON BASE ·</textPath>
            </text>
          </svg>
          <div className="badge-core" aria-hidden="true">
            <BrandMark size={30} />
          </div>
          {callouts.map((c, i) => (
            <motion.div
              key={i}
              className={`callout c${i}`}
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ delay: 0.5 + i * 0.12 }}
            >
              {c}
            </motion.div>
          ))}
        </>
      )}
      <div className="cover-tag">{tag}</div>
      {footer && <div className="cover-foot">{footer}</div>}
    </div>
  );
}

/** Three dots per edition (main, second, accent) and its name, like a product's colourway picker. */
export function EditionDots() {
  const [edition, choose] = useEdition();
  const current = EDITIONS.find((e) => e.id === edition) ?? EDITIONS[0]!;
  return (
    <div className="editions" role="radiogroup" aria-label="Colour edition">
      {EDITIONS.map((e) => (
        <button
          key={e.id}
          role="radio"
          aria-checked={e.id === edition}
          aria-label={`${e.name} edition`}
          title={`${e.name} edition`}
          className={`edition ${e.id === edition ? "on" : ""}`}
          onClick={() => choose(e.id)}
          style={{ background: `conic-gradient(${e.main} 0 60%, ${e.second} 0 90%, ${e.accent} 0)` }}
        />
      ))}
      <span className="edition-name">{current.name} edition</span>
    </div>
  );
}

/** A number that counts up from 0 when it scrolls into view (display only). */
export function CountUp({ value, decimals = 2, prefix = "" }: { value: number; decimals?: number; prefix?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const inView = useInView(ref, { once: true });
  const mv = useMotionValue(0);
  const text = useTransform(
    mv,
    (v) => `${prefix}${v.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: decimals })}`,
  );
  useEffect(() => {
    if (!inView) return;
    const c = animate(mv, value, { duration: 0.9, ease: [0.22, 1, 0.36, 1] });
    return () => c.stop();
  }, [inView, value, mv]);
  return (
    <motion.span ref={ref} className="num">
      {text}
    </motion.span>
  );
}

/** A tiny pixel courier (an envelope with wings) that flaps, for empty lists. */
export function Sprite() {
  const reduce = useReducedMotion();
  const body = [
    "..xxxxxxxxxx..",
    "..x........x..",
    "..xx......xx..",
    "..x.x....x.x..",
    "..x..xxxx..x..",
    "..x........x..",
    "..xxxxxxxxxx..",
  ];
  const wingUp = ["x............x", "xx..........xx", ".xx........xx."];
  const wingDown = [".xx........xx.", "xx..........xx", "x............x"];
  const px = (rows: string[], y0: number, fill: string) =>
    rows.flatMap((row, y) =>
      [...row].map((ch, x) =>
        ch === "x" ? <rect key={`${y0}-${x}-${y}`} x={x} y={y0 + y} width="1" height="1" style={{ fill }} /> : null,
      ),
    );
  return (
    <motion.svg
      className="sprite"
      viewBox="0 0 14 14"
      animate={reduce ? undefined : { y: [0, -3, 0] }}
      transition={{ duration: 1.2, repeat: Infinity, ease: "easeInOut" }}
      aria-hidden="true"
    >
      <motion.g animate={reduce ? undefined : { opacity: [1, 0, 1] }} transition={{ duration: 0.5, repeat: Infinity }}>
        {px(wingUp, 1, "var(--accent)")}
      </motion.g>
      <motion.g animate={reduce ? undefined : { opacity: [0, 1, 0] }} transition={{ duration: 0.5, repeat: Infinity }}>
        {px(wingDown, 1, "var(--accent)")}
      </motion.g>
      {px(body, 5, "var(--text)")}
    </motion.svg>
  );
}
