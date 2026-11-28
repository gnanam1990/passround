// LOCAL Telegram provider simulator: a real HTTP server speaking the Bot API surface Passround uses,
// plus an update factory. Evidence produced with it is PASS_LOCAL_SIMULATED_PROVIDER, never live
// Telegram evidence. It records every call so tests can assert exactly what users would see.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { TgUpdate } from "./adapter.ts";
import type { TelegramUser } from "./auth.ts";

export interface RecordedCall {
  method: string;
  body: Record<string, unknown>;
}

export type ScriptedFault =
  | { kind: "BLOCKED" }
  | { kind: "RATE_LIMITED"; retryAfter: number }
  | { kind: "CHAT_MIGRATED"; to: number }
  | { kind: "HANG"; ms: number }
  | { kind: "SERVER_ERROR" };

export class TelegramSimulator {
  readonly calls: RecordedCall[] = [];
  private server: Server | null = null;
  private faults: ScriptedFault[] = [];
  private nextMessageId = 1000;
  private updateId = 500_000;
  apiBase = "";

  constructor(readonly botToken: string) {}

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? "");
        const reply = (status: number, json: object) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(json));
        };
        if (!m || m[1] !== this.botToken)
          return reply(401, { ok: false, error_code: 401, description: "Unauthorized" });
        const parsed = body ? JSON.parse(body) : {};
        this.calls.push({ method: m[2]!, body: parsed });
        const sends = m[2] === "sendMessage" || m[2] === "sendPhoto";
        const fault = sends ? this.faults.shift() : undefined;
        if (fault?.kind === "BLOCKED")
          return reply(403, { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" });
        if (fault?.kind === "RATE_LIMITED") {
          return reply(429, {
            ok: false,
            error_code: 429,
            description: "Too Many Requests",
            parameters: { retry_after: fault.retryAfter },
          });
        }
        if (fault?.kind === "CHAT_MIGRATED") {
          return reply(400, {
            ok: false,
            error_code: 400,
            description: "Bad Request: group chat was upgraded to a supergroup chat",
            parameters: { migrate_to_chat_id: fault.to },
          });
        }
        if (fault?.kind === "SERVER_ERROR")
          return reply(502, { ok: false, error_code: 502, description: "Bad Gateway" });
        if (fault?.kind === "HANG") {
          setTimeout(() => reply(200, { ok: true, result: { message_id: this.nextMessageId++ } }), fault.ms);
          return;
        }
        reply(200, { ok: true, result: sends ? { message_id: this.nextMessageId++ } : true });
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", () => r()));
    this.apiBase = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  inject(...faults: ScriptedFault[]): void {
    this.faults.push(...faults);
  }

  /** Messages sent, text and DR-0057 photo cards alike; a photo's caption is its `text`. */
  sent(chatId?: number | string): RecordedCall[] {
    return this.calls
      .filter(
        (c) =>
          (c.method === "sendMessage" || c.method === "sendPhoto") &&
          (chatId === undefined || String(c.body.chat_id) === String(chatId)),
      )
      .map((c) => (c.method === "sendPhoto" ? { ...c, body: { ...c.body, text: c.body.caption } } : c));
  }

  message(
    from: TelegramUser,
    chat: { id: number; type: "private" | "group" | "supergroup" },
    text: string,
    updateId?: number,
  ): TgUpdate {
    return {
      update_id: updateId ?? ++this.updateId,
      message: { message_id: this.nextMessageId++, date: Math.floor(Date.now() / 1000), chat, from, text },
    };
  }
}
