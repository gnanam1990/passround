// Telegram update handler (FR-13, T-026, T-027). Verified updates become canonical commands;
// financial status is only ever rendered from canonical state (outbox or a canonical read).
import type { Hex } from "viem";
import {
  acceptChannelCommand,
  aliasLookupDigest,
  CHANNEL_CODES,
  claimableHandle,
  displayUsername,
  DOMAINS,
  DomainError,
  formatUnits,
  hexToBuf,
  historyLines,
  emailAlias,
  maskEmail,
  maskPhone,
  parseRequestText,
  phoneAlias,
  projection,
  queueEmailInvite,
  queuePhoneInvite,
  recipientCommitmentFor,
  recordProvenUsername,
  renderRequest,
  rowToIntent,
  tagHint,
  TenantKeys,
  transitionIntent,
  usernameOfWallet,
  walletOfUsername,
  withTenantTx,
  type IntentRecord,
  type JournalDeps,
  type Tx,
} from "@passround/domain";
import { invitationToken, walletOf } from "@passround/policy";
import { aliasesOf, type TelegramUser } from "./auth.ts";
import type { BotApiClient } from "./botapi.ts";
import { HELP_TEXT, parseCommand } from "./commands.ts";
import { TokenBucket } from "./ratelimit.ts";
import { escapeHtml, miniAppUrl, renderStatus, shortId } from "./render.ts";

export interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
}

export interface TgMessage {
  message_id: number;
  date: number;
  chat: TgChat;
  from?: TelegramUser & { is_bot?: boolean };
  text?: string;
  migrate_to_chat_id?: number;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: { id: string; from: TelegramUser; data?: string; message?: TgMessage };
  my_chat_member?: { chat: TgChat; new_chat_member: { status: string } };
}

export type AdapterOutcome =
  | { kind: "INTENT_ACCEPTED"; intentId: Hex }
  | { kind: "DUPLICATE"; intentId: Hex | null }
  | { kind: "REJECTED_INPUT"; reason: string }
  | { kind: "INVITATION_SENT"; invitationId: string }
  | { kind: "REPLIED"; command: string }
  | { kind: "THROTTLED" }
  | { kind: "IGNORED"; reason: string }
  | { kind: "BOT_REMOVED"; chatId: number };

export interface TelegramAdapterDeps {
  journal: JournalDeps;
  tenantId: string;
  adapterAccountId: string;
  bot: BotApiClient;
  botUsername: string;
  approvalOrigin: string;
  limiter?: TokenBucket;
  /** DR-0051: whether this server can email a paid address (paying an email is refused otherwise). */
  emailPayments?: boolean;
  /**
   * DR-0060: called for each command a user sends in their private chat with the bot, so a website sign-in can be
   * told there. Failures are ignored: it never changes the reply.
   */
  onPrivateChat?: (userId: number, chatId: number) => Promise<void>;
}

const PAYMENT_TTL_SECONDS = 24 * 3600;

/** DR-0032: how a recipient alias is shown. A phone number is always masked. */
export function recipientLabel(alias: string): string {
  if (alias.startsWith("tg:u:")) return displayUsername(alias.slice(5));
  if (alias.startsWith("+")) return maskPhone(alias.slice(1));
  if (alias.startsWith("email:")) return maskEmail(alias.slice("email:".length));
  const tagged = /^(tg|dc|ig|xc):@(.+)$/.exec(alias);
  if (tagged) return `@${tagged[2]}.${tagged[1] === "xc" ? "x" : tagged[1]}`;
  return alias.replace(/^tg:/, "");
}

export class TelegramAdapter {
  private readonly limiter: TokenBucket;
  private readonly keys: TenantKeys;

  constructor(readonly deps: TelegramAdapterDeps) {
    this.limiter = deps.limiter ?? new TokenBucket(10, 10 / 60);
    this.keys = new TenantKeys(deps.journal.keys, deps.tenantId);
  }

  private page(path: string, fragment?: string): string {
    return miniAppUrl(this.deps.approvalOrigin, path, this.deps.adapterAccountId, fragment);
  }

  private walletButton() {
    return { text: "Set up wallet", web_app: { url: this.page("/wallet") } };
  }

  /** "Open wallet" for a Telegram user who already has one, "Set up wallet" for everyone else. */
  private async walletButtonFor(userId: number) {
    const w = await walletOf(this.deps.journal.pool, this.deps.journal.keys, this.deps.tenantId, `tg:id:${userId}`);
    return w ? { text: "Open wallet", web_app: { url: this.page("/wallet") } } : this.walletButton();
  }

  /**
   * CLAIMABLE intents whose recipient commitment matches one of this Telegram user's aliases. Security scan F31: a
   * recipient pinned to the Telegram account that first bound it (F-13) is shown only to that account, never to
   * whoever holds the @username now.
   */
  private async claimableFor(c: Tx, user: TelegramUser, prefix: string | null): Promise<IntentRecord[]> {
    const commitments = aliasesOf(user).map((a) => hexToBuf(recipientCommitmentFor(this.keys, a)));
    const pin = hexToBuf(this.keys.commit("Passround.BoundPlatform.v1", `TELEGRAM:${user.id}`));
    const params: unknown[] = [this.deps.tenantId, commitments, pin];
    let sql = `SELECT p.* FROM payment_intents p
        LEFT JOIN recipients r ON r.tenant_id = p.tenant_id AND r.recipient_commitment = p.recipient_commitment
       WHERE p.tenant_id = $1 AND p.recipient_commitment = ANY($2) AND p.state = 'CLAIMABLE'
         AND (r.bound_platform_digest IS NULL OR r.bound_platform_digest = $3)`;
    if (prefix) {
      params.push(hexToBuf(prefix));
      sql += " AND substring(p.intent_id from 1 for octet_length($4::bytea)) = $4";
    }
    sql += " ORDER BY p.created_at DESC LIMIT 3";
    return (await c.query(sql, params)).rows.map(rowToIntent);
  }

  private senderHash(userId: number): Hex {
    return this.keys.commit(DOMAINS.senderPlatform, CHANNEL_CODES.TELEGRAM, String(userId));
  }

  private conversationHash(chatId: number): Hex {
    return this.keys.commit(DOMAINS.conversation, CHANNEL_CODES.TELEGRAM, String(chatId));
  }

  private async reply(
    chatId: number,
    text: string,
    buttons?: { text: string; url?: string; web_app?: { url: string } }[],
  ) {
    await this.deps.bot.sendMessage(chatId, text, buttons ? { replyMarkup: { inline_keyboard: [buttons] } } : {});
  }

  /**
   * The recipient's invitation. In a group the recipient may be reading, so it is a "Connect wallet" deep link.
   * In the sender's own private chat that button is not theirs (opening it is refused as "not for your Telegram
   * account"), so the sender gets a share button to forward the same token-free link to the recipient.
   */
  private inviteButton(m: TgMessage, invitationId: string): { text: string; url: string } {
    const link = `https://t.me/${this.deps.botUsername}?start=inv_${invitationId}`;
    if (m.chat.type !== "private") return { text: "Connect wallet", url: link };
    const note = "Connect a wallet on Passround to receive USDC from me:";
    return {
      text: "Send them the invite",
      url: `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(note)}`,
    };
  }

  /**
   * DR-0032 section 4: Telegram proved this user's username just now (signed update), so remember it for their
   * wallet. Paying your own `@name.tg` from another app is then refused as a self-payment.
   */
  private async recordProven(user: TelegramUser): Promise<void> {
    const name = user.username?.toLowerCase();
    if (!name || !/^[a-z0-9_]{4,32}$/.test(name)) return;
    const w = await walletOf(this.deps.journal.pool, this.deps.journal.keys, this.deps.tenantId, `tg:id:${user.id}`);
    if (!w) return;
    await withTenantTx(this.deps.journal.pool, this.deps.tenantId, (c) =>
      recordProvenUsername(c, this.keys, {
        alias: `tg:@${name}`,
        platformKey: `TELEGRAM:${user.id}`,
        wallet: w.account,
      }),
    );
  }

  private async findIntent(
    c: Tx,
    userId: number,
    prefix: string | null,
    conversation?: number,
  ): Promise<IntentRecord[]> {
    const params: unknown[] = [this.deps.tenantId, hexToBuf(this.senderHash(userId))];
    let sql = "SELECT * FROM payment_intents WHERE tenant_id = $1 AND sender_platform_id_hash = $2";
    if (prefix) {
      params.push(hexToBuf(prefix));
      sql += ` AND substring(intent_id from 1 for octet_length($3::bytea)) = $3`;
    }
    if (conversation !== undefined) {
      params.push(hexToBuf(this.conversationHash(conversation)));
      sql += ` AND conversation_hash = $${params.length}`;
    }
    sql += " ORDER BY created_at DESC LIMIT 3";
    return (await c.query(sql, params)).rows.map(rowToIntent);
  }

  async handleUpdate(update: TgUpdate): Promise<AdapterOutcome> {
    if (update.my_chat_member) {
      const s = update.my_chat_member.new_chat_member.status;
      if (s === "kicked" || s === "left") return { kind: "BOT_REMOVED", chatId: update.my_chat_member.chat.id };
      return { kind: "IGNORED", reason: "membership change" };
    }
    if (update.edited_message) return { kind: "IGNORED", reason: "edits never change an existing payment" };
    if (update.callback_query) return this.handleCallback(update.callback_query);
    const m = update.message;
    if (!m || !m.from || m.from.is_bot) return { kind: "IGNORED", reason: "no human sender" };
    if (m.migrate_to_chat_id) return { kind: "IGNORED", reason: "chat migrated" };
    const cmd = parseCommand(m.text, this.deps.botUsername);
    if (cmd.kind === "IGNORED") return { kind: "IGNORED", reason: "not a command" };
    // DR-0021: keyed on the user alone, so joining many groups does not multiply one person's allowance.
    if (!this.limiter.take(`u:${m.from.id}`)) return { kind: "THROTTLED" };
    if (m.from.username) await this.recordProven(m.from);
    if (m.chat.type === "private" && this.deps.onPrivateChat)
      await this.deps.onPrivateChat(m.from.id, m.chat.id).catch(() => {});
    const group = m.chat.type !== "private";
    // Plain "help" or "wallet" (no slash) is someone talking; in a group it is not addressed to the bot.
    if (
      group &&
      !m.text?.trim().startsWith("/") &&
      (cmd.kind === "HELP" || cmd.kind === "WALLET" || cmd.kind === "REFUNDS")
    )
      return { kind: "IGNORED", reason: "plain words in a group" };

    switch (cmd.kind) {
      case "HELP":
        await this.reply(m.chat.id, HELP_TEXT);
        return { kind: "REPLIED", command: "help" };
      case "INVALID":
        await this.reply(m.chat.id, escapeHtml(cmd.reason));
        return { kind: "REJECTED_INPUT", reason: cmd.reason };
      case "SPLIT":
        return this.handleRequestText(m, cmd.text);
      case "HISTORY": {
        const w = await walletOf(
          this.deps.journal.pool,
          this.deps.journal.keys,
          this.deps.tenantId,
          `tg:id:${m.from!.id}`,
        );
        const lines = w
          ? await withTenantTx(this.deps.journal.pool, this.deps.tenantId, (c) =>
              historyLines(c, this.deps.tenantId, w.account),
            )
          : [];
        await this.reply(
          m.chat.id,
          escapeHtml(w ? (lines.length ? lines.join("\n") : "No payments yet.") : "Set up your wallet first: /wallet"),
        );
        return { kind: "REPLIED", command: "history" };
      }
      case "REQUEST":
        // DR-0013: a request to an Passround username returns a pay link for the payer.
        if (cmd.payerAlias.startsWith("tg:u:"))
          return this.handleRequestText(
            m,
            `request @${cmd.payerAlias.slice(5)}.arc ${formatUnits(BigInt(cmd.amountMinor))} ${cmd.purpose}`,
          );
        await this.reply(
          m.chat.id,
          `${escapeHtml(recipientLabel(cmd.payerAlias))}: you were asked to pay ${formatUnits(BigInt(cmd.amountMinor))} USDC ` +
            `(${escapeHtml(cmd.purpose)}). To pay, send /pay with the recipient and amount; you approve it privately with your passkey.`,
        );
        return { kind: "REPLIED", command: "request" };
      case "PAY":
        return this.handlePay(update, m, cmd);
      case "STATUS": {
        const found = await withTenantTx(this.deps.journal.pool, this.deps.tenantId, (c) =>
          this.findIntent(c, m.from!.id, cmd.intentPrefix, cmd.intentPrefix ? undefined : m.chat.id),
        );
        const text = found.length
          ? found.map((i) => renderStatus(projection(i, i.rowVersion), { group })).join("\n\n")
          : "No payments found for you here.";
        await this.reply(m.chat.id, text);
        return { kind: "REPLIED", command: "status" };
      }
      case "CANCEL":
        return this.handleCancel(m, cmd.intentPrefix);
      case "START":
        return this.handleStart(m, cmd.payload);
      case "WALLET":
        if (group) {
          await this.reply(m.chat.id, "Open a private chat with me to set up your wallet.");
        } else {
          // A linked chat sees its wallet and an Open button; only a chat without one is asked to set one up.
          const w = await walletOf(
            this.deps.journal.pool,
            this.deps.journal.keys,
            this.deps.tenantId,
            `tg:id:${m.from!.id}`,
          );
          if (w) {
            const name = await withTenantTx(this.deps.journal.pool, this.deps.tenantId, (c) =>
              usernameOfWallet(c, this.deps.tenantId, w.account),
            );
            const short = `${w.account.slice(0, 6)}…${w.account.slice(-4)}`;
            await this.reply(
              m.chat.id,
              `Your Passround wallet: ${name ? `<b>${escapeHtml(displayUsername(name))}</b> · ` : ""}<code>${short}</code>. You approve every payment with its passkey.`,
              [{ text: "Open wallet", web_app: { url: this.page("/wallet") } }],
            );
          } else {
            await this.reply(m.chat.id, "Your Passround wallet is a passkey smart account on Arc.", [
              this.walletButton(),
            ]);
          }
        }
        return { kind: "REPLIED", command: "wallet" };
      case "CLAIMS":
        return this.handleClaims(m, null);
      case "REFUNDS":
        return this.handleRefunds(m, group);
    }
    return { kind: "IGNORED", reason: "unhandled" };
  }

  private async handlePay(
    update: TgUpdate,
    m: TgMessage,
    cmd: Extract<ReturnType<typeof parseCommand>, { kind: "PAY" }>,
  ): Promise<AdapterOutcome> {
    const expiresAt = new Date((m.date + PAYMENT_TTL_SECONDS) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const who = escapeHtml(recipientLabel(cmd.recipientAlias));
    // DR-0032: a phone number only in a private chat, and only ever stored as its keyed WhatsApp identity.
    const phone = cmd.recipientAlias.startsWith("+");
    if (phone && m.chat.type !== "private") {
      await this.reply(m.chat.id, "Send a phone number to me in a private chat, not here. Nothing was created.");
      return { kind: "REJECTED_INPUT", reason: "PHONE_IN_GROUP" };
    }
    // DR-0051: an email address, likewise only in a private chat and only ever stored as its keyed alias.
    const email = cmd.recipientAlias.startsWith("email:") ? cmd.recipientAlias.slice("email:".length) : null;
    if (email && !this.deps.emailPayments) {
      await this.reply(m.chat.id, "Paying an email address is not switched on yet. Nothing was created.");
      return { kind: "REJECTED_INPUT", reason: "EMAIL_OFF" };
    }
    if (email && m.chat.type !== "private") {
      await this.reply(m.chat.id, "Send an email address to me in a private chat, not here. Nothing was created.");
      return { kind: "REJECTED_INPUT", reason: "EMAIL_IN_GROUP" };
    }
    const recipientAlias = phone
      ? phoneAlias(this.keys, cmd.recipientAlias.slice(1))
      : email
        ? emailAlias(this.keys, email)
        : cmd.recipientAlias;
    let r;
    try {
      r = await acceptChannelCommand(this.deps.journal, {
        tenantId: this.deps.tenantId,
        adapterAccountId: this.deps.adapterAccountId,
        channel: "TELEGRAM",
        sourceEventId: `update:${update.update_id}`,
        sourceMessageId: String(m.message_id),
        conversationRef: String(m.chat.id),
        // Receipts for a group request go to the sender's private chat (its id is the user id).
        deliveryRef: m.chat.type === "private" ? undefined : String(m.from!.id),
        senderPlatformId: String(m.from!.id),
        command: "PAY",
        provenance: cmd.provenance,
        payload: {
          recipientAlias,
          amountMinor: cmd.amountMinor,
          asset: "USDC",
          purpose: cmd.purpose,
          modePreference: cmd.mode,
          expiresAt,
        },
      });
    } catch (e) {
      if (e instanceof DomainError) return { kind: "REJECTED_INPUT", reason: e.code };
      throw e;
    }
    if (
      r.kind === "ACCEPTED" &&
      (r.invitationId || r.intent.mode === "RESERVE") &&
      !recipientAlias.startsWith("tg:@")
    ) {
      // DR-0032: a Discord or Instagram name, or a phone number. The recipient proves it in that app.
      // Security scan 2026-11-26 F14: the reply is the same whether or not that identity already has a wallet, so
      // /pay cannot be used to find out who holds one.
      const amount = formatUnits(r.intent.terms.amount);
      // DR-0034: Passround may tell the number itself once the reservation is funded (if a template is set up).
      if (phone && r.invitationId)
        await withTenantTx(this.deps.journal.pool, this.deps.tenantId, (c) =>
          queuePhoneInvite(c, this.keys, r.invitationId!, cmd.recipientAlias.slice(1)),
        );
      if (email && r.invitationId)
        await withTenantTx(this.deps.journal.pool, this.deps.tenantId, (c) =>
          queueEmailInvite(c, this.keys, r.invitationId!, email),
        );
      const how = recipientAlias.startsWith("dc:@")
        ? "Ask them to run /wallet with the Passround app on Discord to connect a wallet."
        : recipientAlias.startsWith("ig:@")
          ? 'Ask them to message "connect" to Passround on Instagram.'
          : recipientAlias.startsWith("xc:@")
            ? 'Ask them to send "connect" to Passround in an X direct message.'
            : email
              ? "Passround emails them a link once you approve; they open it to connect a wallet."
              : 'They message "connect" to Passround on WhatsApp from that number (Passround may message them first).';
      await this.reply(
        m.chat.id,
        `${amount} USDC for ${who} will be held for up to 24 hours once you approve it. If they have no Passround wallet yet: ${how} ` +
          "You confirm their wallet before it is released, and you can refund it if they never connect.",
      );
      return { kind: "INTENT_ACCEPTED", intentId: r.intent.intentId };
    }
    if (r.kind === "ACCEPTED" && r.invitationId) {
      // DR-0003 reservation: the sender approves holding the money now; the recipient connects a wallet.
      // No token in the shared chat: the deep link only opens a private chat where identity is checked.
      const amount = formatUnits(r.intent.terms.amount);
      await this.reply(
        m.chat.id,
        m.chat.type === "private"
          ? `${amount} USDC for ${who} will be held once you approve it on the payment message. ` +
              `${who} has no wallet yet: send them the invite. You confirm their wallet before it is released.`
          : `${who}: ${amount} USDC will be held for you once the sender approves. ` +
              "Connect a wallet to receive it; the sender then confirms your wallet before it is released.",
        [this.inviteButton(m, r.invitationId)],
      );
      return { kind: "INTENT_ACCEPTED", intentId: r.intent.intentId };
    }
    if (r.kind === "ACCEPTED" && r.intent.mode === "DIRECT" && /^(?:tg|dc|ig|xc):@|^wa:id:/.test(recipientAlias)) {
      // DR-0033: someone the sender trusted at an earlier release; paid straight to the wallet confirmed then.
      await this.reply(
        m.chat.id,
        m.chat.type === "private"
          ? `${who} is trusted: once you approve, ${formatUnits(r.intent.terms.amount)} USDC goes straight to the ` +
              "wallet you confirmed for them. It can't be undone."
          : `Payment <code>${shortId(r.intent.intentId)}</code> created. The sender approves it in a private chat with me.`,
      );
      return { kind: "INTENT_ACCEPTED", intentId: r.intent.intentId };
    }
    if (r.kind === "ACCEPTED" && r.intent.mode === "RESERVE") {
      // DR-0032: a Telegram name that already has a wallet is still held for the sender to release.
      await this.reply(
        m.chat.id,
        `${who} already has a Passround wallet. Once you approve, ${formatUnits(r.intent.terms.amount)} USDC is held ` +
          "and you release it to them with your passkey.",
      );
      return { kind: "INTENT_ACCEPTED", intentId: r.intent.intentId };
    }
    if (r.kind === "ACCEPTED") {
      if (m.chat.type !== "private") {
        // The group gets one token-free, amount-free line; status and the approve button go to the sender's DM.
        await this.reply(
          m.chat.id,
          `Payment <code>${shortId(r.intent.intentId)}</code> created. The sender approves it in a private chat with me.`,
        );
      }
      return { kind: "INTENT_ACCEPTED", intentId: r.intent.intentId };
    }
    if (r.kind === "DUPLICATE") return { kind: "DUPLICATE", intentId: r.intent?.intentId ?? null };
    if (r.kind === "REJECTED_INPUT") {
      const why =
        r.reason === "SENDER_UNBOUND"
          ? "Connect your Passround wallet first: open /start in a private chat with me."
          : r.reason === "UNSUPPORTED"
            ? "That asset is not supported. Only USDC is supported."
            : r.reason === "UNKNOWN_USERNAME"
              ? `No Passround user ${recipientLabel(cmd.recipientAlias)}. ${tagHint(cmd.recipientAlias.slice(5))} Nothing was created.`
              : r.reason === "SELF_PAYMENT"
                ? "That's you: you can't pay yourself. Nothing was created."
                : "The request is incomplete or invalid. Nothing was created.";
      await this.reply(m.chat.id, escapeHtml(why));
      return { kind: "REJECTED_INPUT", reason: r.reason };
    }
    const invitationId = String(r.detail.invitationId ?? "");
    if (!invitationId) {
      await this.reply(m.chat.id, "That recipient is not available. Nothing was created.");
      return { kind: "REJECTED_INPUT", reason: "RECIPIENT_UNAVAILABLE" };
    }
    // No token in the shared chat: the deep link only opens a private chat where identity is checked.
    await this.reply(
      m.chat.id,
      m.chat.type === "private"
        ? `${who} has not connected a wallet yet. No money has moved. Send them the invite; once they connect, pay again.`
        : `${who} has not connected a wallet yet. No money has moved. ${who} can connect privately; the sender then approves a new claim payment.`,
      [this.inviteButton(m, invitationId)],
    );
    return { kind: "INVITATION_SENT", invitationId };
  }

  private async handleCancel(m: TgMessage, prefix: string): Promise<AdapterOutcome> {
    const text = await withTenantTx(this.deps.journal.pool, this.deps.tenantId, async (c) => {
      const [intent] = await this.findIntent(c, m.from!.id, prefix);
      if (!intent) return "No matching payment of yours was found.";
      if (["DRAFT", "APPROVAL_REQUIRED", "AUTHORIZED"].includes(intent.state)) {
        await transitionIntent(c, this.deps.tenantId, intent.intentId, {
          to: "REJECTED",
          eventType: "USER_CANCELLED",
          actor: `telegram:${this.senderHash(m.from!.id).slice(0, 10)}`,
          reasonCode: "USER_CANCELLED",
        });
        return `Payment <code>${shortId(intent.intentId)}</code> cancelled before any money moved.`;
      }
      if (intent.state === "CLAIMABLE")
        return "Escrowed funds can only be cancelled with the recipient's consent. Use the app to request it.";
      return `Payment <code>${shortId(intent.intentId)}</code> is ${escapeHtml(intent.state)} and cannot be cancelled here.`;
    });
    await this.reply(m.chat.id, text);
    return { kind: "REPLIED", command: "cancel" };
  }

  /** DR-0013: `request @name.arc 10 …` and `split 30 … @a.arc …` only produce pay links; nothing is created. */
  private async handleRequestText(m: TgMessage, text: string): Promise<AdapterOutcome> {
    const cmd = parseRequestText(text);
    if (!cmd) return { kind: "IGNORED", reason: "not a request" };
    if (cmd.kind === "INVALID") {
      await this.reply(m.chat.id, escapeHtml(cmd.reason));
      return { kind: "REJECTED_INPUT", reason: "INVALID_REQUEST" };
    }
    const pool = this.deps.journal.pool;
    const tenantId = this.deps.tenantId;
    const w = await walletOf(pool, this.deps.journal.keys, tenantId, `tg:id:${m.from!.id}`);
    if (!w) {
      await this.reply(m.chat.id, "Set up your Passround wallet first: open /wallet in a private chat with me.");
      return { kind: "REPLIED", command: cmd.kind.toLowerCase() };
    }
    const me = await withTenantTx(pool, tenantId, (c) => usernameOfWallet(c, tenantId, w.account));
    const text2 = await renderRequest(cmd, {
      origin: this.deps.approvalOrigin,
      me,
      exists: async (h) => !!(await withTenantTx(pool, tenantId, (c) => walletOfUsername(c, tenantId, h))),
      walletLink: () => "open /wallet in a private chat with me",
    });
    await this.reply(m.chat.id, escapeHtml(text2));
    return { kind: "REPLIED", command: cmd.kind.toLowerCase() };
  }

  private async handleStart(m: TgMessage, payload: string | null): Promise<AdapterOutcome> {
    if (m.chat.type !== "private") {
      await this.reply(m.chat.id, "Open a private chat with me to continue.");
      return { kind: "REPLIED", command: "start" };
    }
    if (payload?.startsWith("pay_")) {
      // DR-0013: opened from a pay page. Telegram start payloads cannot carry ".", so pages encode it as "-".
      const handle = claimableHandle(payload.slice(4).replace(/-/g, "."));
      if (!handle) return { kind: "REJECTED_INPUT", reason: "BAD_REFERENCE" };
      const name = displayUsername(handle);
      await this.reply(
        m.chat.id,
        escapeHtml(`To pay ${name}, send: /pay ${name} <amount> <note>\nFor example: /pay ${name} 5 lunch`),
      );
      return { kind: "REPLIED", command: "start-pay" };
    }
    if (payload?.startsWith("inv_")) {
      const invitationId = payload.slice(4);
      if (!/^[0-9a-f-]{36}$/.test(invitationId)) return { kind: "REJECTED_INPUT", reason: "BAD_INVITATION" };
      const allowed = await withTenantTx(this.deps.journal.pool, this.deps.tenantId, async (c) => {
        const r = await c.query<{ alias_lookup_digest: Buffer; state: string }>(
          `SELECT r.alias_lookup_digest, i.state FROM recipient_invitations i JOIN recipients r USING (tenant_id, mapping_id)
           WHERE i.tenant_id = $1 AND i.invitation_id = $2`,
          [this.deps.tenantId, invitationId],
        );
        const row = r.rows[0];
        if (!row || row.state !== "OPEN") return false;
        return aliasesOf(m.from!).some((a) =>
          row.alias_lookup_digest.equals(hexToBuf(aliasLookupDigest(this.keys, a))),
        );
      });
      if (!allowed) {
        await this.reply(m.chat.id, "This invitation is not for your Telegram account or is no longer open.");
        return { kind: "REJECTED_INPUT", reason: "NOT_INVITED" };
      }
      const token = invitationToken(this.keys, invitationId);
      await this.reply(
        m.chat.id,
        "Connect the wallet that should receive this payment. The invitation alone cannot move money.",
        [{ text: "Connect wallet", web_app: { url: this.page(`/invite/${invitationId}`, `t=${token}`) } }],
      );
      return { kind: "REPLIED", command: "start-invitation" };
    }
    if (payload?.startsWith("approve_")) {
      const prefix = `0x${payload.slice(8).toLowerCase()}`;
      if (!/^0x[0-9a-f]{6,64}$/.test(prefix)) return { kind: "REJECTED_INPUT", reason: "BAD_REFERENCE" };
      const [intent] = await withTenantTx(this.deps.journal.pool, this.deps.tenantId, (c) =>
        this.findIntent(c, m.from!.id, prefix),
      );
      if (!intent) {
        await this.reply(m.chat.id, "No matching payment of yours was found.");
        return { kind: "REJECTED_INPUT", reason: "NOT_SENDER" };
      }
      await this.reply(m.chat.id, renderStatus(projection(intent, intent.rowVersion), { group: false }), [
        { text: "Review and approve", web_app: { url: this.page(`/approve/${intent.intentId}`) } },
      ]);
      return { kind: "REPLIED", command: "start-approve" };
    }
    if (payload?.startsWith("claim_")) {
      const prefix = `0x${payload.slice(6).toLowerCase()}`;
      if (!/^0x[0-9a-f]{6,64}$/.test(prefix)) return { kind: "REJECTED_INPUT", reason: "BAD_REFERENCE" };
      return this.handleClaims(m, prefix);
    }
    if (payload?.startsWith("release_")) {
      const prefix = `0x${payload.slice(8).toLowerCase()}`;
      if (!/^0x[0-9a-f]{6,64}$/.test(prefix)) return { kind: "REJECTED_INPUT", reason: "BAD_REFERENCE" };
      const [intent] = await withTenantTx(this.deps.journal.pool, this.deps.tenantId, (c) =>
        this.findIntent(c, m.from!.id, prefix),
      );
      if (!intent || intent.state !== "RELEASABLE") {
        await this.reply(m.chat.id, "No payment of yours is waiting for release.");
        return { kind: "REJECTED_INPUT", reason: "NOT_RELEASABLE" };
      }
      await this.reply(m.chat.id, renderStatus(projection(intent, intent.rowVersion), { group: false }), [
        { text: "Confirm and release", web_app: { url: this.page(`/release/${intent.intentId}`) } },
      ]);
      return { kind: "REPLIED", command: "start-release" };
    }
    if (payload?.startsWith("refund_")) {
      const prefix = `0x${payload.slice(7).toLowerCase()}`;
      if (!/^0x[0-9a-f]{6,64}$/.test(prefix)) return { kind: "REJECTED_INPUT", reason: "BAD_REFERENCE" };
      const [intent] = await withTenantTx(this.deps.journal.pool, this.deps.tenantId, (c) =>
        this.findIntent(c, m.from!.id, prefix),
      );
      if (!intent || intent.state !== "REFUNDABLE") {
        await this.reply(m.chat.id, "No refundable payment of yours was found.");
        return { kind: "REJECTED_INPUT", reason: "NOT_REFUNDABLE" };
      }
      await this.reply(m.chat.id, renderStatus(projection(intent, intent.rowVersion), { group: false }), [
        { text: "Refund", web_app: { url: this.page(`/refund/${intent.intentId}`) } },
      ]);
      return { kind: "REPLIED", command: "start-refund" };
    }
    await this.reply(m.chat.id, HELP_TEXT, [await this.walletButtonFor(m.from!.id)]);
    return { kind: "REPLIED", command: "start" };
  }

  /**
   * DR-0029: one Refund button per payment this Telegram user sent that expired unclaimed (five at most). Found only
   * by the sender commitment, like the refund deep link; the refund itself still needs the sender wallet's passkey.
   */
  private async handleRefunds(m: TgMessage, group: boolean): Promise<AdapterOutcome> {
    if (group) {
      await this.reply(m.chat.id, "Open a private chat with me to refund.");
      return { kind: "REPLIED", command: "refund" };
    }
    const due = await withTenantTx(this.deps.journal.pool, this.deps.tenantId, async (c) =>
      (
        await c.query(
          `SELECT * FROM payment_intents WHERE tenant_id = $1 AND sender_platform_id_hash = $2 AND state = 'REFUNDABLE'
           ORDER BY created_at LIMIT 5`,
          [this.deps.tenantId, hexToBuf(this.senderHash(m.from!.id))],
        )
      ).rows.map(rowToIntent),
    );
    if (!due.length) {
      await this.reply(m.chat.id, "Nothing to refund: no payment you sent has expired unclaimed.");
      return { kind: "REPLIED", command: "refund" };
    }
    for (const intent of due)
      await this.reply(m.chat.id, renderStatus(projection(intent, intent.rowVersion), { group: false }), [
        { text: "Refund", web_app: { url: this.page(`/refund/${intent.intentId}`) } },
      ]);
    return { kind: "REPLIED", command: "refund" };
  }

  /** Lists claims waiting for this user. Only the recipient proven by Telegram identity sees them. */
  private async handleClaims(m: TgMessage, prefix: string | null): Promise<AdapterOutcome> {
    if (m.chat.type !== "private") {
      await this.reply(m.chat.id, "Open a private chat with me to see your claims.");
      return { kind: "REPLIED", command: "claims" };
    }
    const found = await withTenantTx(this.deps.journal.pool, this.deps.tenantId, (c) =>
      this.claimableFor(c, m.from!, prefix),
    );
    if (!found.length) {
      await this.reply(m.chat.id, "No payments are waiting for you to claim.");
      return { kind: "REPLIED", command: "claims" };
    }
    for (const intent of found) {
      await this.reply(m.chat.id, renderStatus(projection(intent, intent.rowVersion), { group: false }), [
        { text: "Claim", web_app: { url: this.page(`/claim/${intent.intentId}`) } },
      ]);
    }
    return { kind: "REPLIED", command: "claims" };
  }

  private async handleCallback(q: NonNullable<TgUpdate["callback_query"]>): Promise<AdapterOutcome> {
    // Buttons can only refresh canonical status. A stale or forged button can never authorize anything.
    const m = /^status:(0x[0-9a-f]{64})$/.exec(q.data ?? "");
    if (!m) {
      await this.deps.bot.answerCallbackQuery(q.id, "This button is no longer supported.");
      return { kind: "IGNORED", reason: "unsupported callback" };
    }
    const [intent] = await withTenantTx(this.deps.journal.pool, this.deps.tenantId, (c) =>
      this.findIntent(c, q.from.id, m[1]!),
    );
    await this.deps.bot.answerCallbackQuery(q.id, intent ? `Status: ${intent.state}` : "Not found");
    return { kind: "REPLIED", command: "callback-status" };
  }
}
