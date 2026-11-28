// M07: the gift pages are the React app's shell, served with a fresh CSP nonce and no-store at their public paths.
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { GIFT_PAGE_PATHS, registerGiftPages } from "../src/gift-pages.ts";

const shell = (nonce: string) => `<!doctype html><script nonce="${nonce}" src="/app/assets/x.js"></script>`;

async function appWith(html: (nonce: string) => string | null) {
  const app = Fastify({ logger: false });
  registerGiftPages(app, html);
  await app.ready();
  return app;
}

describe("gift page shells", () => {
  it("serves every gift page with its own nonce, the SPA CSP and no-store", async () => {
    const app = await appWith(shell);
    const nonces = new Set<string>();
    for (const url of ["/", "/a/appr_1234567890ab", "/g/AbCdEfGhIjKl", "/stats", "/legal", "/link"]) {
      const r = await app.inject({ method: "GET", url });
      expect(r.statusCode, url).toBe(200);
      expect(r.headers["content-type"]).toContain("text/html");
      expect(r.headers["cache-control"]).toBe("no-store");
      expect(r.headers["referrer-policy"]).toBe("no-referrer");
      const nonce = /nonce="([^"]+)"/.exec(r.body)?.[1];
      expect(nonce).toBeTruthy();
      expect(String(r.headers["content-security-policy"])).toContain(`'nonce-${nonce}'`);
      nonces.add(nonce!);
    }
    expect(nonces.size).toBe(6);
    expect(GIFT_PAGE_PATHS).toContain("/g/:code");
    await app.close();
  });

  it("refuses malformed ids instead of serving a page", async () => {
    const app = await appWith(shell);
    expect((await app.inject({ method: "GET", url: "/g/../../etc" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/a/%3Cscript%3E" })).statusCode).toBe(404);
    await app.close();
  });

  it("without a built web app the root still opens the dashboard and gift pages say so plainly", async () => {
    const app = await appWith(() => null);
    const root = await app.inject({ method: "GET", url: "/" });
    expect(root.statusCode).toBe(302);
    expect(root.headers.location).toBe("/me");
    const g = await app.inject({ method: "GET", url: "/g/AbCdEfGhIjKl" });
    expect(g.statusCode).toBe(503);
    await app.close();
  });
});
