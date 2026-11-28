// Telegram outbox sender (FR-09, INV-09): renders the canonical projection carried by an outbox
// message and maps Bot API outcomes to explicit delivery results. It never reads or changes money state.
import type pg from "pg";
import { readIdentity, TenantKeys, withTenantTx, type AssetUnits, type KeyMaterial } from "@passround/domain";
import type { ChannelSender, DeliveryResult, OutboxMessage } from "@passround/reconciliation";
import type { BotApiClient, InlineButton } from "./botapi.ts";
import { miniAppUrl, renderStatus, shortId, type StatusProjection } from "./render.ts";

export interface TelegramSenderConfig {
  pool: pg.Pool;
  keys: KeyMaterial;
  bot: BotApiClient;
  botUsername: string;
  approvalOrigin: string;
  /** The asset this deployment moves, for amounts in messages. */
  asset: AssetUnits;
}

/** DR-0057: the card shown for a step that needs the sender's passkey. */
const CARD: Partial<Record<string, string>> = {
  DRAFT: "approve",
  APPROVAL_REQUIRED: "approve",
  RELEASABLE: "release",
  REFUNDABLE: "refund",
};
/** Bot API answers when it cannot use a photo URL (nothing was sent). */
const PHOTO_ERROR = /photo|file|url|image|web page content/i;

function isGroupChat(chatId: string): boolean {
  return chatId.startsWith("-");
}

export class TelegramChannelSender implements ChannelSender {
  constructor(private readonly cfg: TelegramSenderConfig) {}

  async deliver(msg: OutboxMessage): Promise<DeliveryResult> {
    if (!msg.deliveryTargetId) return { result: "FAILED", error: "no delivery target", retryable: false };
    const target = await withTenantTx(this.cfg.pool, msg.tenantId, (c) =>
      readIdentity(c, new TenantKeys(this.cfg.keys, msg.tenantId), BigInt(msg.deliveryTargetId!)),
    );
    if (!target) return { result: "FAILED", error: "delivery target was revoked", retryable: false };
    const chatId = target.replace(/^TELEGRAM:/, "");
    const group = isGroupChat(chatId);
    const p = msg.payload as unknown as StatusProjection;
    const text = renderStatus(p, { group, asset: this.cfg.asset });
    const buttons: InlineButton[] = [];
    const deepLink = (kind: string) => `https://t.me/${this.cfg.botUsername}?start=${kind}_${shortId(p.intentId)}`;
    const page = (path: string) => miniAppUrl(this.cfg.approvalOrigin, path, msg.adapterAccountId);
    // Web App buttons are private-chat only; groups get a deep link into the private chat, where the
    // bot checks who is asking before it shows the page.
    if (p.state === "APPROVAL_REQUIRED" || p.state === "DRAFT") {
      buttons.push(
        group
          ? { text: "Approve privately", url: deepLink("approve") }
          : { text: "Review and approve", web_app: { url: page(`/approve/${p.intentId}`) } },
      );
    }
    // The receipt goes to the conversation the request came from. In a group the recipient can open the
    // claim privately; in the sender's own chat a claim button would be for someone else.
    if (p.state === "CLAIMABLE" && group) buttons.push({ text: "Claim (recipient)", url: deepLink("claim") });
    // DR-0003: the recipient connected a wallet; only the sender can release, after confirming it.
    if (p.state === "RELEASABLE") {
      buttons.push(
        group
          ? { text: "Release (sender)", url: deepLink("release") }
          : { text: "Confirm and release", web_app: { url: page(`/release/${p.intentId}`) } },
      );
    }
    if (p.state === "REFUNDABLE") {
      buttons.push(
        group
          ? { text: "Refund (sender)", url: deepLink("refund") }
          : { text: "Refund", web_app: { url: page(`/refund/${p.intentId}`) } },
      );
    }
    const opts = buttons.length ? { replyMarkup: { inline_keyboard: [buttons] } } : {};
    // DR-0057: in a private chat a step that needs the passkey comes as the Passround card (a generic image, never the
    // payment's details) with the status as its caption. If Telegram cannot fetch the image, nothing was sent, so
    // the same message goes out as text.
    const card = group ? null : CARD[p.state];
    const photo = card && text.length <= 1024 ? `${this.cfg.approvalOrigin}/brand/${card}.png` : null;
    let r = photo
      ? await this.cfg.bot.sendPhoto(chatId, photo, text, opts)
      : await this.cfg.bot.sendMessage(chatId, text, opts);
    if (photo && !r.ok && r.kind === "PERMANENT" && r.code === 400 && PHOTO_ERROR.test(r.description))
      r = await this.cfg.bot.sendMessage(chatId, text, opts);
    if (!r.ok && r.kind === "MIGRATED") r = await this.cfg.bot.sendMessage(r.migrateToChatId, text, opts);
    if (r.ok) return { result: "ACCEPTED", providerRef: `tg:${r.messageId}` };
    if (r.kind === "AMBIGUOUS") return { result: "UNKNOWN", error: r.description };
    if (r.kind === "RETRYABLE") return { result: "FAILED", error: `${r.code} ${r.description}`, retryable: true };
    return { result: "FAILED", error: `${"code" in r ? r.code : ""} ${r.description}`.trim(), retryable: false };
  }
}
