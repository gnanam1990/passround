// Audit run-2 F-24: anonymous website limits are kept per client, with a larger shared ceiling as a backstop, so one
// client that empties its own bucket no longer locks every other user out. The client is `req.ip`, which is the real
// address only when TRUST_PROXY_HOPS matches the proxies in front of the server (Render: 1). If it does not match,
// every request shares one key and this behaves exactly like the old server-wide bucket, never worse.
import { isIP } from "node:net";
import type { FastifyRequest } from "fastify";
import { TokenBucket } from "@passround/telegram";

/**
 * Who is calling, for rate limits only (never for authorization). On Render, traffic passes Cloudflare and then
 * Render's load balancer, so the right-most X-Forwarded-For entry is an internal address that changes per request.
 * Cloudflare sets True-Client-IP to the real client (a client-sent value is overwritten), so CLIENT_IP_HEADER names
 * that header. A missing or malformed value falls back to req.ip (TRUST_PROXY_HOPS), so limits are never weaker.
 */
export function clientAddress(header: string | null | undefined): (req: FastifyRequest) => string {
  return (req) => {
    if (header) {
      const v = req.headers[header];
      const s = typeof v === "string" ? v.trim() : "";
      if (isIP(s)) return limitKey(s);
    }
    return limitKey(req.ip);
  };
}

/**
 * Security scan 2026-11-26 F10/F24: one host usually holds a whole IPv6 /64, so an IPv6 client is keyed by that
 * prefix; otherwise every address in it would get its own bucket. IPv4 (and IPv4-mapped) addresses stay as they are.
 */
export function limitKey(ip: string): string {
  if (isIP(ip) !== 6 || /^::ffff:\d/i.test(ip)) return ip;
  const [head, tail = ""] = ip.toLowerCase().split("%")[0]!.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

export class ClientLimiter {
  private readonly perClient: TokenBucket;
  private readonly all: TokenBucket;

  /** `capacity` per client, refilling `refillPerSecond`; the shared backstop is `backstopFactor` times both. */
  constructor(capacity: number, refillPerSecond: number, backstopFactor = 10, now?: () => number) {
    this.perClient = new TokenBucket(capacity, refillPerSecond, now);
    this.all = new TokenBucket(capacity * backstopFactor, refillPerSecond * backstopFactor, now);
  }

  /** The client's own bucket is charged first, so a client already over its limit cannot drain the shared one. */
  take(client: string): boolean {
    return this.perClient.take(`ip:${client}`) && this.all.take("all");
  }
}
