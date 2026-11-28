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

/** Reads `#p=<claim principal>` once, keeps it in memory only, and removes it from the address bar. */
export function takePrincipal(): string | null {
  const m = /[#&]p=([^&]+)/.exec(location.hash);
  if (m) {
    principal = decodeURIComponent(m[1]!);
    history.replaceState(null, "", location.pathname + location.search);
  }
  return principal;
}

export async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (principal) headers["passround-claim"] = principal;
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

export interface BrowserAssertion {
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

/** Signs `challenge` (0x hex) with the user's passkey. Throws a plain message when it cannot. */
export async function passkeySign(challenge: string): Promise<BrowserAssertion> {
  if (!window.PublicKeyCredential || !navigator.credentials)
    throw new Error("This browser cannot use passkeys. Try Chrome, Safari or Edge on a recent phone.");
  const cred = (await navigator.credentials.get({
    publicKey: { challenge: hexBytes(challenge), userVerification: "required", timeout: 120_000 },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("The passkey request was cancelled.");
  const a = cred.response as AuthenticatorAssertionResponse;
  return {
    authenticatorData: b64u(a.authenticatorData),
    clientDataJSON: b64u(a.clientDataJSON),
    signature: b64u(a.signature),
  };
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
