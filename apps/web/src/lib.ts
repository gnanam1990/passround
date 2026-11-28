// API calls, passkey sign-in and formatting. Money is integer minor units (strings from the API, bigint here);
// it is never a JavaScript float.

export type Channel =
  | "TELEGRAM"
  | "IMESSAGE"
  | "WHATSAPP"
  | "DISCORD"
  | "SLACK"
  | "SMS"
  | "MESSENGER"
  | "INSTAGRAM"
  | "REDDIT"
  | "X"
  | "WEB"
  | "GOOGLE_CHAT"
  | "TEAMS"
  | "LINE"
  | "VIBER"
  | "WECHAT"
  | "RCS"
  | "XMTP"
  /** DR-0067: USDC that reached the wallet outside Passround (read from the chain). */
  | "CHAIN";

export interface Me {
  account: string;
  username: string | null;
  displayName: string;
  bio: string;
  avatarVersion: string | null;
  bannerVersion: string | null;
  usdcBalanceMinor: string | null;
  network: string;
  chats: { linkId: string; channel: Channel; linkedVia: string; linkedAt: string }[];
  stats: {
    sentMinor: string;
    receivedMinor: string;
    payments: number;
    pending: number;
    months: { month: string; sentMinor: string; receivedMinor: string }[];
  };
  /** DR-0041: set while Passround moves to a new address. */
  move?: { newOrigin: string; oldOrigin: string; onOldHost: boolean; movedTo: string | null } | null;
  /** DR-0060: how this session signed in. LINKED is "view and start": locked actions ask for the passkey first. */
  session?: { level: "PASSKEY" | "LINKED"; provider: SessionProvider };
}

export type SessionProvider = "PASSKEY" | "TELEGRAM" | "X" | "DISCORD" | "EMAIL";

export interface Item {
  intentId: string;
  direction: "SENT" | "RECEIVED";
  amountMinor: string;
  counterparty: string;
  status: string;
  state: string;
  channel: Channel;
  createdAt: string;
  /** DR-0067: the Base transaction of USDC that reached the wallet outside Passround. */
  txHash?: string;
}

export interface Detail extends Item {
  mode: number;
  expiresAt: string;
  settlementTx: string | null;
  timeline: { state: string; at: string }[];
}

export interface PublicProfile {
  username: string;
  handle: string;
  displayName: string;
  bio: string;
  walletShort: string;
  avatarVersion: string | null;
  bannerVersion: string | null;
  telegramBot: string | null;
  whatsappNumber: string | null;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The server's code, e.g. STEP_UP when a view-only session must confirm with the passkey (DR-0060). */
    readonly code = "",
  ) {
    super(message);
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const j = (await r.json().catch(() => ({}))) as { message?: string; code?: string };
  if (!r.ok) throw new ApiError(j.message || "Something went wrong.", r.status, j.code ?? "");
  return j as T;
}

// ------------------------------------------------------------------ passkey

const b64u = (buf: ArrayBuffer) => {
  let bin = "";
  for (const b of new Uint8Array(buf)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const hexToBytes = (h: string) => {
  const s = h.replace(/^0x/, "");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
};

/** Asks the browser for a passkey signature over a server challenge from `challengePath`. */
async function passkeyProof(challengePath: string, cancelled: string) {
  if (!window.PublicKeyCredential || !navigator.credentials) throw new Error("This browser cannot use passkeys.");
  const ch = await api<{ token: string; challenge: string; rpId: string }>("POST", challengePath);
  const cred = (await navigator.credentials.get({
    publicKey: { challenge: hexToBytes(ch.challenge), rpId: ch.rpId, userVerification: "required", timeout: 120000 },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error(cancelled);
  const a = cred.response as AuthenticatorAssertionResponse;
  return {
    token: ch.token,
    credentialId: b64u(cred.rawId),
    assertion: {
      authenticatorData: b64u(a.authenticatorData),
      clientDataJSON: b64u(a.clientDataJSON),
      signature: b64u(a.signature),
    },
  };
}

/** Signs in with any Passround passkey on this site; the server checks it is a wallet's key. */
export async function signInWithPasskey(): Promise<void> {
  await api("POST", "/v1/me/session", await passkeyProof("/v1/me/challenge", "Sign-in was cancelled."));
  rememberDevice();
}

// ------------------------------------------------------------------ DR-0060 sign in without the passkey

export interface SignInOptions {
  telegram: { bot: string; botId: string } | null;
  x: boolean;
  discord: boolean;
  email: boolean;
}
const NO_SIGN_IN: SignInOptions = { telegram: null, x: false, discord: false, email: false };

/** Which other sign-ins this site offers (each gives a view-only session; money still needs the passkey). */
export const signInOptions = () => api<SignInOptions>("GET", "/v1/public/sign-in").catch(() => NO_SIGN_IN);

export const SIGN_IN_NAME: Record<SessionProvider, string> = {
  PASSKEY: "your passkey",
  TELEGRAM: "Telegram",
  X: "X",
  DISCORD: "Discord",
  EMAIL: "an email code",
};

/** Telegram's own sign-in page, which comes back to /me with the signed result in the fragment. */
export function telegramSignInUrl(botId: string): string {
  const q = new URLSearchParams({ bot_id: botId, origin: location.origin, return_to: `${location.origin}/me` });
  return `https://oauth.telegram.org/auth?${q}`;
}

/** This tab started a Telegram sign-in (security scan F4): only then is a returning #tgAuthResult used. */
const TG_STARTED = "passround-tg-signin";

/** Starts a Telegram sign-in from this page (the server's state cookie, and this tab's mark), then goes there. */
export async function startTelegramSignIn(botId: string): Promise<void> {
  await api("POST", "/v1/me/sign-in/telegram/start");
  try {
    sessionStorage.setItem(TG_STARTED, String(Date.now()));
  } catch {
    /* storage may be off; the server's cookie still guards the sign-in */
  }
  location.assign(telegramSignInUrl(botId));
}

/**
 * After Telegram's sign-in page: sends the signed result in `#tgAuthResult=` to the server and clears it from the
 * address bar. Returns false when there is none.
 */
export async function finishTelegramSignIn(): Promise<boolean> {
  const m = /[#&]tgAuthResult=([^&]+)/.exec(location.hash);
  if (!m) return false;
  history.replaceState(null, "", location.pathname + location.search);
  // A result this tab did not ask for (a link someone sent) is dropped, never sent (security scan F4).
  let started: boolean;
  try {
    const at = Number(sessionStorage.getItem(TG_STARTED));
    sessionStorage.removeItem(TG_STARTED);
    started = at > 0 && Date.now() - at < 10 * 60_000;
  } catch {
    started = true; // storage off: the server's cookie decides
  }
  if (!started) throw new Error("That Telegram sign-in was not started on this page, so it was ignored.");
  let fields: Record<string, unknown>;
  try {
    const raw = decodeURIComponent(m[1]!).replace(/-/g, "+").replace(/_/g, "/");
    fields = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(raw), (c) => c.charCodeAt(0))));
  } catch {
    throw new Error("Telegram sent back something we could not read. Try again.");
  }
  await api("POST", "/v1/me/sign-in/telegram", fields);
  return true;
}

const SIGN_IN_RESULT: Record<string, string> = {
  not_linked:
    "That account is not linked to a Passround wallet yet. Sign in with your passkey, or link it from a chat.",
  failed: "That sign-in did not work. Try again.",
  cancelled: "Sign-in was cancelled.",
};

/** What came back from an X or Discord sign-in (`/me?signin=…`), as a message, and removed from the address bar. */
export function takeSignInResult(): string {
  const p = new URLSearchParams(location.search);
  const r = p.get("signin");
  if (!r) return "";
  p.delete("signin");
  const q = p.toString();
  history.replaceState(null, "", location.pathname + (q ? `?${q}` : "") + location.hash);
  return SIGN_IN_RESULT[r] ?? "";
}

export const emailSignInStart = (email: string) =>
  api<{ sent: boolean; to: string }>("POST", "/v1/me/sign-in/email/start", { email });
export const emailSignInVerify = (email: string, code: string) =>
  api("POST", "/v1/me/sign-in/email/verify", { email, code });

/** The email linked to this wallet (masked), and whether this server can send email at all. */
export const myEmail = () => api<{ email: string | null; available: boolean }>("GET", "/v1/me/email");
export const linkEmailStart = (email: string) =>
  api<{ sent: boolean; to: string }>("POST", "/v1/me/email/start", { email });
export const linkEmailVerify = (email: string, code: string) =>
  api<{ email: string }>("POST", "/v1/me/email/verify", { email, code });
export const unlinkEmail = () => api("DELETE", "/v1/me/email");

export interface DeviceSession {
  ref: string;
  level: "PASSKEY" | "LINKED";
  provider: SessionProvider;
  device: string;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}
export const listSessions = () =>
  api<{ level: "PASSKEY" | "LINKED"; provider: SessionProvider; sessions: DeviceSession[] }>("GET", "/v1/me/sessions");
export const revokeSession = (ref: string) => api("POST", `/v1/me/sessions/${encodeURIComponent(ref)}/revoke`);
export const signOutEverywhere = () => api<{ signedOut: number }>("POST", "/v1/me/sessions/revoke-all");

// ------------------------------------------------------------------ DR-0031 create a wallet on the website

const fromB64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** DR-0049: whether the site greets signed-out visitors with "Coming soon" (before the mainnet launch). */
export const siteComingSoon = () =>
  api<{ comingSoon: boolean }>("GET", "/v1/public/site").then(
    (r) => r.comingSoon === true,
    () => false,
  );

/** DR-0050: puts an email address on the launch waitlist (the server stores it encrypted). */
export const joinWaitlist = (email: string) =>
  api<{ joined: boolean }>("POST", "/v1/public/waitlist", { email, consent: true });

/** Whether this site may create a wallet right now (the server caps website wallets per day). */
export const walletSetupOpen = () =>
  api<{ open: boolean }>("GET", "/v1/public/wallet-setup").then(
    (r) => r.open,
    () => false,
  );

/** Creates a passkey on this device and a wallet for it; the new wallet is signed in. */
export async function createWalletWithPasskey(): Promise<void> {
  if (!window.PublicKeyCredential || !navigator.credentials) throw new Error("This browser cannot use passkeys.");
  const ch = await api<{
    webKey: string;
    token: string;
    challenge: string;
    userHandle: string;
    rpId: string;
    userName: string;
  }>("POST", "/v1/me/wallet/challenge");
  const cred = (await navigator.credentials.create({
    publicKey: {
      rp: { id: ch.rpId, name: "Passround" },
      user: { id: fromB64u(ch.userHandle), name: ch.userName, displayName: ch.userName },
      challenge: hexToBytes(ch.challenge),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      attestation: "none",
      timeout: 120000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("Creating the passkey was cancelled.");
  const r = cred.response as AuthenticatorAttestationResponse;
  if (typeof r.getPublicKey !== "function" || typeof r.getAuthenticatorData !== "function")
    throw new Error("This browser cannot create a Passround passkey. Update it or use another browser.");
  const pk = r.getPublicKey();
  if (!pk) throw new Error("This passkey type is not supported. Use your device's built-in passkey.");
  await api("POST", "/v1/me/wallet", {
    webKey: ch.webKey,
    token: ch.token,
    registration: {
      credentialId: b64u(cred.rawId),
      clientDataJSON: b64u(r.clientDataJSON),
      authenticatorData: b64u(r.getAuthenticatorData()),
      publicKey: b64u(pk),
      publicKeyAlgorithm: r.getPublicKeyAlgorithm(),
    },
  });
  rememberDevice();
}

/** Claims an Passround username for the signed-in wallet; its passkey approves it. */
export async function claimUsername(name: string): Promise<string> {
  const proof = await passkeyProof("/v1/me/username/challenge", "Claiming the username was cancelled.");
  return (await api<{ username: string }>("POST", "/v1/me/username", { username: name, ...proof })).username;
}

// This device has signed in or made a wallet before, so the welcome page opens on "Welcome back". It is only a
// hint for which face to show first (never a secret); storage may be unavailable.
const KNOWN_KEY = "passround-known";
export function rememberDevice() {
  try {
    localStorage.setItem(KNOWN_KEY, "1");
  } catch {
    /* private mode */
  }
}
export function knownDevice(): boolean {
  try {
    return localStorage.getItem(KNOWN_KEY) === "1";
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ DR-0028 linking chat apps

export interface LinkCode {
  code: string;
  expiresAt: string;
  telegramBot: string | null;
  whatsappNumber: string | null;
}

export const newLinkCode = () => api<LinkCode>("POST", "/v1/me/link-code");

/** Unlinks one chat from this wallet; the wallet's passkey approves it. */
/** DR-0033: trust someone who already joined Passround (`@name` or a 0x wallet), approved with this wallet's passkey. */
export async function trustPerson(to: string): Promise<void> {
  const proof = await passkeyProof("/v1/me/trusted/challenge", "Adding them was cancelled.");
  await api("POST", "/v1/me/trusted/add", { to, ...proof });
}

export async function unlinkChat(linkId: string): Promise<number> {
  const proof = await passkeyProof("/v1/me/chats/challenge", "Unlinking was cancelled.");
  const r = await api<{ remaining: number }>("POST", `/v1/me/chats/${encodeURIComponent(linkId)}/unlink`, proof);
  return r.remaining;
}

// ------------------------------------------------------------------ DR-0041 move to the new address

export interface MovePreview {
  from: string;
  to: string;
  balanceMinor: string;
  openPayments: number;
  chats: number;
  username: string | null;
  newUsername: string | null;
  sendNowMinor: string;
  blocked: string | null;
}

/** On the old address: what moving this wallet to the wallet of `code` would do. Moves nothing. */
export const previewMove = (code: string) => api<MovePreview>("POST", "/v1/me/move/preview", { moveCode: code });

/** On the old address: moves this wallet's chats, username and settings to the new wallet; its passkey approves. */
export async function moveWallet(code: string): Promise<{ to: string; chats: number; username: string | null }> {
  const proof = await passkeyProof("/v1/me/move/challenge", "Moving was cancelled.");
  return api("POST", "/v1/me/move", { moveCode: code, ...proof });
}

// ------------------------------------------------------------------ formatting

/** "1234500" -> "1.2345" (USDC has 6 decimals). */
export function usdc(minor: string | null | undefined): string {
  if (minor == null) return "—";
  const v = BigInt(minor);
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(7, "0");
  const whole = s.slice(0, -6).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = s.slice(-6).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** "1234500" -> "1.2345" with no thousands separators (for CSV files). */
export function usdcPlain(minor: string): string {
  return usdc(minor).replace(/,/g, "");
}

/** Whole USDC for animated counters and chart heights (display only, never for money logic). */
export function usdcWhole(minor: string): number {
  return Number(BigInt(minor) / 10_000n) / 100;
}

export const CHANNEL_LABEL: Record<Channel, string> = {
  TELEGRAM: "Telegram",
  IMESSAGE: "iMessage",
  WHATSAPP: "WhatsApp",
  DISCORD: "Discord",
  SLACK: "Slack",
  SMS: "SMS",
  MESSENGER: "Messenger",
  INSTAGRAM: "Instagram",
  REDDIT: "Reddit",
  X: "X",
  WEB: "Web",
  GOOGLE_CHAT: "Google Chat",
  TEAMS: "Microsoft Teams",
  LINE: "LINE",
  VIBER: "Viber",
  WECHAT: "WeChat",
  RCS: "RCS",
  XMTP: "XMTP",
  CHAIN: "On chain",
};

/** Each chat app's own brand colour (Simple Icons values), used for its logo, the avatar ring and chat circles.
 *  X is black on its own brand, so it takes the page's text colour to stay visible in both themes. */
export const CHANNEL_COLOR: Record<Channel, string> = {
  TELEGRAM: "#26a5e4",
  IMESSAGE: "#34da50",
  WHATSAPP: "#25d366",
  DISCORD: "#5865f2",
  SLACK: "#e01e5a",
  SMS: "var(--warn)",
  MESSENGER: "#0866ff",
  INSTAGRAM: "#ff0069",
  REDDIT: "#ff4500",
  X: "var(--text)",
  WEB: "var(--accent)",
  GOOGLE_CHAT: "#34a853",
  TEAMS: "#5059c9",
  LINE: "#00c300",
  VIBER: "#7360f2",
  WECHAT: "#07c160",
  RCS: "#1a73e8",
  XMTP: "var(--text)",
  CHAIN: "var(--muted)",
};

export function when(iso: string): string {
  const d = new Date(iso);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

export const STATE_LABEL: Record<string, string> = {
  DRAFT: "Created",
  APPROVAL_REQUIRED: "Waiting for approval",
  AUTHORIZED: "Approved with passkey",
  SUBMITTING: "Sending",
  SUBMITTED: "On its way",
  CONFIRMED: "Settled on Base",
  CLAIMABLE: "Waiting for claim",
  CLAIMED: "Claimed",
  RESERVED: "Held for the recipient",
  RELEASABLE: "Ready to release",
  RELEASED: "Released",
  REFUNDABLE: "Refund available",
  REFUNDED: "Refunded",
  CANCELLED: "Cancelled",
  REJECTED: "Not sent",
  FAILED: "Not sent",
  REVERTED: "Not sent",
  UNKNOWN: "Checking the chain",
  EXPIRED: "Expired",
};

/** A stable 32-bit seed from an address, for the generated avatar. */
export function seedOf(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

// ------------------------------------------------------------------ DR-0027 profile picture and banner

export type ImageKind = "avatar" | "banner";
const SIZES: Record<ImageKind, [number, number]> = { avatar: [480, 480], banner: [1500, 500] };

/** The URL of a wallet's own image (signed in) or a public profile's image, versioned so caches stay right. */
export const myImageUrl = (kind: ImageKind, version: string | null) =>
  version ? `/v1/me/images/${kind}?v=${version}` : null;
export const publicImageUrl = (handle: string, kind: ImageKind, version: string | null) =>
  version ? `/v1/public/profile/${encodeURIComponent(handle)}/${kind}?v=${version}` : null;

/**
 * Crops the picked file to the frame (square picture, 3:1 banner) from its centre, scales it down and re-encodes
 * it in the browser. Re-encoding drops whatever the original carried (camera EXIF, GPS location).
 */
export async function prepareImage(file: File, kind: ImageKind): Promise<Blob> {
  const [w, h] = SIZES[kind];
  const bmp = await createImageBitmap(file);
  const scale = Math.max(w / bmp.width, h / bmp.height);
  const sw = w / scale;
  const sh = h / scale;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  canvas.getContext("2d")!.drawImage(bmp, (bmp.width - sw) / 2, (bmp.height - sh) / 2, sw, sh, 0, 0, w, h);
  bmp.close();
  for (const [type, quality] of [
    ["image/webp", 0.86],
    ["image/jpeg", 0.86],
  ] as const) {
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, type, quality));
    if (blob && blob.type === type) return blob;
  }
  throw new Error("This browser cannot prepare images.");
}

export async function uploadImage(kind: ImageKind, blob: Blob): Promise<string> {
  const r = await fetch(`/v1/me/images/${kind}`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": blob.type },
    body: blob,
  });
  const j = (await r.json().catch(() => ({}))) as { message?: string; version?: string };
  if (!r.ok) throw new ApiError(j.message || "Could not upload the image.", r.status);
  return j.version!;
}

export async function removeImage(kind: ImageKind): Promise<void> {
  const r = await fetch(`/v1/me/images/${kind}`, { method: "DELETE", credentials: "same-origin" });
  if (!r.ok && r.status !== 404) throw new ApiError("Could not remove the image.", r.status);
}
