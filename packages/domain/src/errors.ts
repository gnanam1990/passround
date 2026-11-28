// Provider and relay error text is untrusted and may embed credentials: RPC and bundler URLs often carry
// an API key in the path or query, and viem error messages include "URL: <transport url>" with only
// basic-auth userinfo stripped. Persisted evidence and journal payloads keep a classified summary only.

const URL_LIKE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const SECRETISH = /\b(?:api[_-]?key|apikey|key|token|secret|access[_-]?token|auth)=([^&\s"']+)/gi;

/** Returns `<ErrorName>: <first line>` with every URL replaced by `<url>`, capped at 160 characters. */
export function providerErrorSummary(e: unknown): string {
  const err = e as { name?: unknown; shortMessage?: unknown; message?: unknown };
  const name = typeof err?.name === "string" && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : "Error";
  const raw =
    typeof err?.shortMessage === "string"
      ? err.shortMessage
      : typeof err?.message === "string"
        ? err.message
        : String(e);
  const firstLine = raw.split(/\r?\n/)[0] ?? "";
  const cleaned = redactUrls(firstLine).trim();
  return `${name}: ${cleaned}`.slice(0, 160);
}

/** Replaces URLs and key=value credential parameters in free text. */
export function redactUrls(text: string): string {
  return text.replace(URL_LIKE, "<url>").replace(SECRETISH, (m, v: string) => m.replace(v, "<redacted>"));
}
