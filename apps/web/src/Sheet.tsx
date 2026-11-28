// A popup sheet: slides up from the bottom on a phone, centred on a wide screen (the same frame as Send). Escape,
// the close button and a tap outside close it.
import { motion } from "motion/react";
import { X } from "lucide-react";
import { useEffect, type ReactNode } from "react";

export function Sheet({
  title,
  onClose,
  children,
  wide = false,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** A little wider on a big screen, for content with tabs (Add money). */
  wide?: boolean;
}) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);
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
        className={wide ? "sheet sheet-wide" : "sheet"}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        initial={{ y: "100%", x: "-50%", opacity: 0.6 }}
        animate={{ y: window.innerWidth > 820 ? "-50%" : 0, x: "-50%", opacity: 1 }}
        exit={{ y: "100%", x: "-50%", opacity: 0 }}
        transition={{ type: "spring", damping: 30, stiffness: 300 }}
      >
        <div className="grab" />
        <div className="card-top">
          <h2 style={{ margin: 0, fontFamily: "var(--display)", fontSize: 20 }}>{title}</h2>
          <button className="btn ghost" style={{ height: 44, padding: "0 12px" }} onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="sheet-body">{children}</div>
      </motion.div>
    </>
  );
}
