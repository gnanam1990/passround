// Outbound network settings for the server process.
//
// Node tries IPv6 and IPv4 side by side ("happy eyeballs") and by default gives each attempt only 250 ms. On Render a
// TCP connect to api.telegram.org takes about 200-320 ms, and the host has no IPv6 route: the IPv4 attempt was cut off,
// the IPv6 one hung, and every bot reply failed with ETIMEDOUT ("fetch failed") on 2026-11-25. Giving each address
// family 2 s keeps the fallback and lets slow but working IPv4 connections finish. This applies to fetch (undici) and
// to node:net / node:https.
import net from "node:net";

export const ADDRESS_ATTEMPT_TIMEOUT_MS = 2000;

export function prepareNetwork(): void {
  net.setDefaultAutoSelectFamilyAttemptTimeout(ADDRESS_ATTEMPT_TIMEOUT_MS);
}
