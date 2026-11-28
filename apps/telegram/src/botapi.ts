// Minimal Telegram Bot API client with explicit outcome classification. The bot token is part of the
// URL path, so URLs are never logged and errors are redacted before they leave this module.
export interface InlineButton {
  text: string;
  url?: string;
  web_app?: { url: string };
  callback_data?: string;
}

export interface SendOptions {
  replyMarkup?: { inline_keyboard: InlineButton[][] };
}

export type BotCallResult =
  | { ok: true; messageId: number; migratedTo?: number; result?: unknown }
  | { ok: false; kind: "RETRYABLE"; code: number; description: string; retryAfter?: number }
  | { ok: false; kind: "PERMANENT"; code: number; description: string }
  | { ok: false; kind: "MIGRATED"; code: number; description: string; migrateToChatId: number }
  | { ok: false; kind: "AMBIGUOUS"; description: string };

export class BotApiClient {
  constructor(
    private readonly token: string,
    private readonly apiBase = "https://api.telegram.org",
    private readonly timeoutMs = 10_000,
  ) {}

  private redact(s: string): string {
    return s.split(this.token).join("<bot-token>");
  }

  async call(method: string, body: Record<string, unknown>): Promise<BotCallResult> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${this.apiBase}/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
    } catch (e) {
      // Network error or timeout after the request may have reached Telegram: delivery is uncertain.
      return { ok: false, kind: "AMBIGUOUS", description: this.redact((e as Error).message) };
    } finally {
      clearTimeout(timer);
    }
    let json: {
      ok?: boolean;
      result?: { message_id?: number };
      error_code?: number;
      description?: string;
      parameters?: { retry_after?: number; migrate_to_chat_id?: number };
    };
    try {
      json = await res.json();
    } catch {
      return { ok: false, kind: "AMBIGUOUS", description: `non-JSON response (HTTP ${res.status})` };
    }
    if (json.ok) return { ok: true, messageId: json.result?.message_id ?? 0, result: json.result };
    const code = json.error_code ?? res.status;
    const description = this.redact(json.description ?? "unknown error");
    if (json.parameters?.migrate_to_chat_id)
      return { ok: false, kind: "MIGRATED", code, description, migrateToChatId: json.parameters.migrate_to_chat_id };
    if (code === 429 || code >= 500)
      return { ok: false, kind: "RETRYABLE", code, description, retryAfter: json.parameters?.retry_after };
    return { ok: false, kind: "PERMANENT", code, description };
  }

  /** M06: a chat member's status ("member", "administrator", "creator", "restricted", "left", "kicked"), or null. */
  async getChatMemberStatus(chatId: number | string, userId: number): Promise<string | null> {
    const r = await this.call("getChatMember", { chat_id: chatId, user_id: userId });
    if (!r.ok) return null;
    const status = (r.result as { status?: unknown } | undefined)?.status;
    return typeof status === "string" ? status : null;
  }

  sendMessage(chatId: number | string, text: string, opts: SendOptions = {}): Promise<BotCallResult> {
    return this.call("sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(opts.replyMarkup ? { reply_markup: opts.replyMarkup } : {}),
    });
  }

  /** DR-0057: a photo (the Passround card, by URL) with the message as its caption and the same buttons. */
  sendPhoto(
    chatId: number | string,
    photoUrl: string,
    caption: string,
    opts: SendOptions = {},
  ): Promise<BotCallResult> {
    return this.call("sendPhoto", {
      chat_id: chatId,
      photo: photoUrl,
      caption,
      parse_mode: "HTML",
      ...(opts.replyMarkup ? { reply_markup: opts.replyMarkup } : {}),
    });
  }

  answerCallbackQuery(id: string, text: string): Promise<BotCallResult> {
    return this.call("answerCallbackQuery", { callback_query_id: id, text });
  }
}
