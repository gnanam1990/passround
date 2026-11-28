// M08 webhooks for the Discord and LINE gift bots. Each lives in its own Fastify scope that keeps the raw body, so
// the platform's signature is checked over the exact bytes it signed before anything is parsed or acted on.
import type { FastifyInstance } from "fastify";
import { verifyDiscord, type DiscordGiftBot } from "./channels/discord.ts";
import { verifyLine, type LineGiftBot } from "./channels/line.ts";

export interface ChannelRouteContext {
  discord?: { publicKey: string; bot: DiscordGiftBot } | undefined;
  line?: { channelSecret: string; bot: LineGiftBot } | undefined;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

const MAX_BODY = 256 * 1024;

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
}

export function registerChannelRoutes(app: FastifyInstance, ctx: ChannelRouteContext): void {
  if (!ctx.discord && !ctx.line) return;
  void app.register(async (scope) => {
    scope.addContentTypeParser("application/json", { parseAs: "buffer", bodyLimit: MAX_BODY }, (_req, body, done) =>
      done(null, body),
    );

    if (ctx.discord) {
      const { publicKey, bot } = ctx.discord;
      scope.post("/v1/channels/discord/interactions", async (req, reply) => {
        const raw = req.body;
        if (!Buffer.isBuffer(raw)) return reply.code(400).send({ error: "bad body" });
        const sig = req.headers["x-signature-ed25519"];
        if (!verifyDiscord(publicKey, raw, sig, req.headers["x-signature-timestamp"]))
          return reply.code(401).send({ error: "bad signature" });
        const body = parseJson(raw);
        if (!body) return reply.code(400).send({ error: "bad body" });
        try {
          return await bot.interaction(body);
        } catch {
          ctx.log?.("gift.discord.failed", {});
          return { type: 4, data: { content: "That did not work. Please try again.", flags: 64 } };
        }
      });
    }

    if (ctx.line) {
      const { channelSecret, bot } = ctx.line;
      scope.post("/v1/channels/line/webhook", async (req, reply) => {
        const raw = req.body;
        if (!Buffer.isBuffer(raw)) return reply.code(400).send({ error: "bad body" });
        if (!verifyLine(channelSecret, raw, req.headers["x-line-signature"]))
          return reply.code(401).send({ error: "bad signature" });
        const body = parseJson(raw);
        if (!body) return reply.code(400).send({ error: "bad body" });
        try {
          await bot.webhook(body);
        } catch {
          ctx.log?.("gift.line.failed", {});
        }
        return { ok: true }; // LINE retries on non-2xx; a failed event is logged, not retried forever
      });
    }
  });
}
