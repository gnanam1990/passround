// A QR code for a pay link, drawn as one SVG path (no canvas, no images). Always dark modules on a light card so
// every phone camera reads it, whatever the page theme. High error correction leaves room for the mark in the middle.
import { motion } from "motion/react";
import { useMemo } from "react";
import { encode } from "uqr";
import { BUBBLE_PATH } from "./visuals.tsx";

export function QrCode({ text, size = 196, label = "QR code" }: { text: string; size?: number; label?: string }) {
  const { d, n } = useMemo(() => {
    const q = encode(text, { ecc: "H", border: 0 });
    const rows = q.data;
    let path = "";
    rows.forEach((row, y) =>
      row.forEach((on, x) => {
        if (on) path += `M${x} ${y}h1v1h-1z`;
      }),
    );
    return { d: path, n: rows.length };
  }, [text]);
  const mark = n * 0.22;
  const at = (n - mark) / 2;
  return (
    <motion.div
      className="qr-box"
      initial={{ opacity: 0, scale: 0.92, rotate: -2 }}
      animate={{ opacity: 1, scale: 1, rotate: 0 }}
      transition={{ type: "spring", stiffness: 200, damping: 18 }}
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${n} ${n}`}
        shapeRendering="crispEdges"
        role="img"
        aria-label={label}
      >
        <path d={d} fill="#18160f" />
        <rect x={at - 0.6} y={at - 0.6} width={mark + 1.2} height={mark + 1.2} rx="1.4" fill="#fffdf8" />
        {/* The brand mark (docs/brand, DR-0043): the Passround bubble T, in the small-size drawing. Fixed colours: a
            QR code is always dark on light, whatever the theme. */}
        <g transform={`translate(${at} ${at}) scale(${mark / 64})`} shapeRendering="geometricPrecision">
          <path d={BUBBLE_PATH} fill="#e88b65" />
          <path d="M20 19h24M32 19v17" fill="none" stroke="#fff8f2" strokeWidth="8" strokeLinecap="round" />
          <circle cx="32" cy="44" r="5" fill="#fff8f2" />
        </g>
      </svg>
    </motion.div>
  );
}
