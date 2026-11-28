// DR-0025: serves the React web app built into apps/web/dist (`pnpm --filter @passround/web build`). The server
// reads the build once per process. Without a build the routes fall back to the plain DR-0023 page.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";

const DIST = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const TYPES: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  woff2: "font/woff2",
  woff: "font/woff",
  svg: "image/svg+xml",
  png: "image/png",
  webp: "image/webp",
};

// Text assets are compressed once, when first read, so phones on slow data fetch ~1/3 of the bytes.
// Fonts and images are already compressed formats.
const COMPRESSIBLE = new Set(["js", "css", "svg"]);

export interface WebAsset {
  type: string;
  body: Buffer;
  br?: Buffer;
  gzip?: Buffer;
}

let index: string | null | undefined;
const assets = new Map<string, WebAsset>();

/** The app's index.html with the response nonce on every script and module preload, or null if not built. */
export function webAppHtml(nonce: string): string | null {
  if (index === undefined) {
    const p = `${DIST}index.html`;
    index = existsSync(p) ? readFileSync(p, "utf8") : null;
  }
  if (!index) return null;
  return index
    .replace(/<script\b/g, `<script nonce="${nonce}"`)
    .replace(/<link rel="modulepreload"/g, `<link rel="modulepreload" nonce="${nonce}"`);
}

/** One built asset by file name (hashed names only, no paths), or null. */
export function webAsset(file: string): WebAsset | null {
  const m = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.([a-z0-9]+)$/.exec(file);
  if (!m || file.includes("..")) return null;
  const ext = m[1]!;
  const type = TYPES[ext];
  if (!type) return null;
  const hit = assets.get(file);
  if (hit) return hit;
  const p = `${DIST}assets/${file}`;
  if (!existsSync(p)) return null; // misses are not cached, so random names cannot grow the map
  const body = readFileSync(p);
  const a: WebAsset = { type, body };
  if (COMPRESSIBLE.has(ext) && body.length > 1024) {
    a.br = brotliCompressSync(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } });
    a.gzip = gzipSync(body, { level: 9 });
  }
  assets.set(file, a);
  return a;
}

/** Picks the smallest encoding the browser accepts: brotli, then gzip, else the plain file. */
export function pickEncoding(a: WebAsset, acceptEncoding: string | undefined): { encoding?: string; body: Buffer } {
  const accepts = (name: string) => new RegExp(`(^|[\\s,])${name}(?!;q=0(\\.0*)?\\b)`, "i").test(acceptEncoding ?? "");
  if (a.br && accepts("br")) return { encoding: "br", body: a.br };
  if (a.gzip && accepts("gzip")) return { encoding: "gzip", body: a.gzip };
  return { body: a.body };
}

/** DR-0025: the React app's CSP. Same-origin scripts, styles and fonts; the nonce admits its entry script. */
export function spaCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}
