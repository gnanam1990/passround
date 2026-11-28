// Light and dark mode, and the colour "edition" (a 60/30/10 trio: main, second, accent). Both are per-browser
// conveniences kept in localStorage; with nothing saved the page follows the system setting and uses Sage (DR-0043).
// Storage can be missing or blocked, so every access is guarded.
import { useEffect, useState } from "react";

export type Theme = "light" | "dark";
export type Edition = "sage" | "tangerine" | "wellington" | "mellow" | "azure" | "bordeaux" | "zypra" | "tapivo";

/** The editions, with their swatches (main 60%, second 30%, accent 10%) for the picker dots. */
export const EDITIONS: { id: Edition; name: string; main: string; second: string; accent: string }[] = [
  { id: "sage", name: "Sage", main: "#f1eee6", second: "#42524c", accent: "#e88b65" },
  { id: "tangerine", name: "Tangerine", main: "#eae2d1", second: "#2b2b2e", accent: "#ff6a14" },
  { id: "wellington", name: "Wellington", main: "#efe6d2", second: "#1f4a35", accent: "#f0402a" },
  { id: "mellow", name: "Mellow", main: "#f6ebd5", second: "#1d3a2e", accent: "#ff3ea5" },
  { id: "azure", name: "Azure", main: "#ede5d7", second: "#6e3f2a", accent: "#1f7bff" },
  { id: "bordeaux", name: "Bordeaux", main: "#e6ddcb", second: "#5b1a26", accent: "#c2364b" },
  { id: "zypra", name: "Zypra", main: "#e9e5ee", second: "#33363d", accent: "#ff6a00" },
  { id: "tapivo", name: "Tapivo", main: "#efe3c8", second: "#5a3a2a", accent: "#ff3d8b" },
];

const THEME_KEY = "passround-theme";
const EDITION_KEY = "passround-edition";

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Not saved; the choice still works for this visit.
  }
}

function savedTheme(): Theme | null {
  const v = read(THEME_KEY);
  return v === "light" || v === "dark" ? v : null;
}
function savedEdition(): Edition {
  const v = read(EDITION_KEY);
  return EDITIONS.some((e) => e.id === v) ? (v as Edition) : "sage";
}

function system(): Theme {
  return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function paintChrome(): void {
  const root = document.documentElement;
  const ed = EDITIONS.find((e) => e.id === root.dataset.edition) ?? EDITIONS[0]!;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", root.dataset.theme === "light" ? ed.main : ed.second);
}

function withEase(fn: () => void): void {
  const root = document.documentElement;
  root.classList.add("theme-anim");
  window.setTimeout(() => root.classList.remove("theme-anim"), 520);
  fn();
}

/** Sets the theme on <html> and the browser chrome colour. `animate` eases colours for a moment. */
type ViewTransitionDoc = Document & { startViewTransition?: (update: () => void) => { finished: Promise<void> } };

/**
 * Sets the theme on <html> and the browser chrome colour. `animate` makes it visible: where the browser supports
 * view transitions, light spreads out of the lamp's bulb (`origin`) when switching to light, and shrinks back into
 * it when switching to dark; elsewhere colours ease for a moment. Reduced motion switches at once.
 */
export function applyTheme(t: Theme, animate = false, origin?: { x: number; y: number }): void {
  const root = document.documentElement;
  const set = () => {
    root.dataset.theme = t;
    paintChrome();
  };
  if (!animate) return set();
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return set();
  const doc = document as ViewTransitionDoc;
  if (!doc.startViewTransition) return withEase(set);
  const x = origin?.x ?? window.innerWidth - 40;
  const y = origin?.y ?? 40;
  const r = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
  root.style.setProperty("--vt-x", `${x}px`);
  root.style.setProperty("--vt-y", `${y}px`);
  root.style.setProperty("--vt-r", `${Math.ceil(r)}px`);
  root.classList.toggle("vt-dark", t === "dark");
  void doc
    .startViewTransition(set)
    .finished.catch(() => undefined)
    .finally(() => root.classList.remove("vt-dark"));
}

/** Call once before the first render so the page never flashes the wrong colours. */
export function initTheme(): void {
  document.documentElement.dataset.edition = savedEdition();
  applyTheme(savedTheme() ?? system());
}

export function useTheme(): [Theme, (origin?: { x: number; y: number }) => void] {
  const [theme, setTheme] = useState<Theme>(() => (document.documentElement.dataset.theme as Theme) ?? "dark");
  useEffect(() => {
    // Follow the system while the person has not picked a theme themselves.
    const mq = window.matchMedia?.("(prefers-color-scheme: light)");
    if (!mq) return;
    const on = () => {
      if (savedTheme()) return;
      const t = system();
      applyTheme(t, true);
      setTheme(t);
    };
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const toggle = (origin?: { x: number; y: number }) => {
    const t: Theme = theme === "dark" ? "light" : "dark";
    applyTheme(t, true, origin);
    write(THEME_KEY, t);
    setTheme(t);
  };
  return [theme, toggle];
}

// Every picker on the page stays in step (the cover dots and the one in Profile).
const listeners = new Set<(e: Edition) => void>();

export function useEdition(): [Edition, (e: Edition) => void] {
  const [edition, setLocal] = useState<Edition>(() => (document.documentElement.dataset.edition as Edition) ?? "sage");
  useEffect(() => {
    listeners.add(setLocal);
    return () => void listeners.delete(setLocal);
  }, []);
  const choose = (e: Edition) => {
    withEase(() => {
      document.documentElement.dataset.edition = e;
      paintChrome();
    });
    write(EDITION_KEY, e);
    listeners.forEach((l) => l(e));
  };
  return [edition, choose];
}
