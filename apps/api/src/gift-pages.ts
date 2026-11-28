// M07: the public gift pages (landing, approval, gift card, stats, legal) are the React app's shell (DR-0025),
// served with a fresh CSP nonce, no-store and no referrer, so a claim link's fragment never leaves the page.
import type { FastifyInstance, FastifyReply } from "fastify";
import { APPROVAL_ID, GIFT_CODE } from "./gift-routes.ts";
import { randomBytes } from "node:crypto";
import { spaCsp, webAppHtml } from "./web-app.ts";

export const GIFT_PAGE_PATHS = ["/", "/a/:id", "/g/:code", "/stats", "/legal", "/link"] as const;

export function registerGiftPages(app: FastifyInstance, html: (nonce: string) => string | null = webAppHtml): void {
  const page = (reply: FastifyReply) => {
    const nonce = randomBytes(16).toString("base64");
    const body = html(nonce);
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
    if (!body) return reply.code(503).type("text/plain; charset=utf-8").send("The web app is not built yet.");
    return reply.header("content-security-policy", spaCsp(nonce)).type("text/html; charset=utf-8").send(body);
  };
  const notFound = (reply: FastifyReply) => reply.code(404).send({ code: "NOT_FOUND", message: "not found" });

  // DR-0044 sent the bare domain to /me; with the web app built it now opens the gift landing instead.
  app.get("/", async (_req, reply) => (html("probe") ? page(reply) : reply.redirect("/me", 302)));
  app.get<{ Params: { id: string } }>("/a/:id", async (req, reply) =>
    APPROVAL_ID.test(req.params.id) ? page(reply) : notFound(reply),
  );
  app.get<{ Params: { code: string } }>("/g/:code", async (req, reply) =>
    GIFT_CODE.test(req.params.code) ? page(reply) : notFound(reply),
  );
  app.get("/stats", async (_req, reply) => page(reply));
  app.get("/legal", async (_req, reply) => page(reply));
  app.get("/link", async (_req, reply) => page(reply)); // M07b: passkey setup from the bot's link
}
