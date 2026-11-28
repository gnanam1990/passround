// Gift pages' API client (M07): the { ok, data, error } envelope, the claim principal from the URL fragment, and
// passkey assertions in the browser shape the server converts (authenticatorData, clientDataJSON, signature).

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

let principal: string | null = null;
let linkSecret: string | null = null;

/** Reads `#p=` (claim principal), `#s=` (link gift secret) and `#t=` (setup token) once, keeps them in memory only,
 * and removes the fragment from the address bar. */
export function takeFragment(): { p: string | null; s: string | null; t: string | null } {
  const get = (k: string) => {
    const m = new RegExp(`[#&]${k}=([^&]+)`).exec(location.hash);
    return m ? decodeURIComponent(m[1]!) : null;
  };
  const p = get("p");
  const s = get("s");
  const t = get("t");
  if (p) principal = p;
  if (s && /^[0-9a-fA-F]{64}$/.test(s)) linkSecret = s;
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  return { p: principal, s: linkSecret, t };
}

/** The claim principal from `#p=` (M07); kept for the gift page. */
export function takePrincipal(): string | null {
  return takeFragment().p;
}

export const hasLinkSecret = () => linkSecret !== null;

export async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (principal) headers["passround-claim"] = principal;
  if (linkSecret) headers["passround-link"] = linkSecret;
  const r = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let env: { ok?: boolean; data?: T; error?: { code: string; message: string } | null } = {};
  try {
    env = await r.json();
  } catch {
    /* not JSON */
  }
  if (!r.ok || !env.ok)
    throw new ApiError(env.error?.code ?? "NETWORK", env.error?.message ?? "Something went wrong.", r.status);
  return env.data as T;
}

const b64u = (buf: ArrayBuffer) => {
  let bin = "";
  for (const b of new Uint8Array(buf)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const hexBytes = (h: string) => {
  const s = h.replace(/^0x/, "");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
};

const fromB64u = (t: string) => {
  const bin = atob(t.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

export interface BrowserAssertion {
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

/** Signs `challenge` (0x hex) with the user's passkey. Throws a plain message when it cannot. */
export async function passkeySign(challenge: string, onlyCredential?: string): Promise<BrowserAssertion> {
  if (!window.PublicKeyCredential || !navigator.credentials)
    throw new Error("This browser cannot use passkeys. Try Chrome, Safari or Edge on a recent phone.");
  const allow = onlyCredential ? [{ type: "public-key" as const, id: fromB64u(onlyCredential) }] : undefined;
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: hexBytes(challenge),
      userVerification: "required",
      timeout: 120_000,
      ...(allow ? { allowCredentials: allow } : {}),
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("The passkey request was cancelled.");
  const a = cred.response as AuthenticatorAssertionResponse;
  return {
    authenticatorData: b64u(a.authenticatorData),
    clientDataJSON: b64u(a.clientDataJSON),
    signature: b64u(a.signature),
  };
}

/** Signs in with any Passround passkey on this device (discoverable credential). */
export async function passkeySignIn(challenge: string): Promise<{ credentialId: string; assertion: BrowserAssertion }> {
  if (!window.PublicKeyCredential || !navigator.credentials)
    throw new Error("This browser cannot use passkeys. Try Chrome, Safari or Edge on a recent phone.");
  const cred = (await navigator.credentials.get({
    publicKey: { challenge: hexBytes(challenge), userVerification: "required", timeout: 120_000 },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("The passkey request was cancelled.");
  const a = cred.response as AuthenticatorAssertionResponse;
  return {
    credentialId: b64u(cred.rawId),
    assertion: {
      authenticatorData: b64u(a.authenticatorData),
      clientDataJSON: b64u(a.clientDataJSON),
      signature: b64u(a.signature),
    },
  };
}

export interface BrowserRegistration {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  publicKey: string;
  publicKeyAlgorithm: number;
}

/** Creates a new passkey for Passround on this device (ES256, discoverable, user verification required). */
export async function passkeyCreate(challenge: string, rpId: string): Promise<BrowserRegistration> {
  if (!window.PublicKeyCredential || !navigator.credentials)
    throw new Error("This browser cannot use passkeys. Try Chrome, Safari or Edge on a recent phone.");
  const userId = crypto.getRandomValues(new Uint8Array(16));
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge: hexBytes(challenge),
      rp: { id: rpId, name: "Passround" },
      user: { id: userId, name: "Passround", displayName: "Passround" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      attestation: "none",
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("The passkey request was cancelled.");
  const r = cred.response as AuthenticatorAttestationResponse;
  const key = r.getPublicKey();
  if (!key) throw new Error("This passkey type is not supported. Try another device.");
  return {
    credentialId: b64u(cred.rawId),
    clientDataJSON: b64u(r.clientDataJSON),
    authenticatorData: b64u(r.getAuthenticatorData()),
    publicKey: b64u(key),
    publicKeyAlgorithm: r.getPublicKeyAlgorithm(),
  };
}

/** Shares typed by a person ("0.5") as raw 8-decimal units, or null when it is not a valid amount. */
export function rawShares(text: string): bigint | null {
  const m = /^(\d{1,12})(?:\.(\d{1,8}))?$/.exec(text.trim());
  if (!m) return null;
  return BigInt(m[1]!) * 100_000_000n + BigInt((m[2] ?? "").padEnd(8, "0") || "0");
}

export interface GiftCardData {
  giftId: string;
  symbol: string;
  amountPerSlotRaw: string;
  slots: { slot: number; state: string }[];
  notBefore: string;
  expiresAt: string;
  message: string | null;
  audienceKind: string;
  status: string;
}

export interface StatsData {
  giftsFunded: number;
  slotsFunded: number;
  slotsClaimed: number;
  slotsRefunded: number;
  recent: { kind: string; tx: string; url: string }[];
}

/** Raw 8-decimal units as shares, trailing zeros trimmed (display only). */
export function shares(raw: string): string {
  const v = BigInt(raw);
  const whole = v / 100_000_000n;
  const frac = (v % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

export const RISK_NOTICE =
  "Tokenized stocks give economic exposure to a company's stock. They are not shares and carry no voting rights. " +
  "Value can go down. Not available in the United States. Not investment advice.";
