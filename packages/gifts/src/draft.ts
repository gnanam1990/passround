// Gift drafts (M05 step 2): a validated command becomes raw slots, checked against the vault's live caps, and an
// unsigned one-operation approve + fund the sender approves with their passkey on the approval page.
import { randomBytes } from "node:crypto";
import { encodeAbiParameters, keccak256, toBytes, toHex, zeroHash, type Address, type Hex } from "viem";
import { giftFundingCallData, giftId as computeGiftId, PassroundVaultArtifact, type GiftTerms } from "@passround/chain";
import { identityCommitment } from "@passround/eligibility";
import { fromUIAmount, parseShares, splitRaw, formatUnits, toUIAmount } from "@passround/stocks";
import { withTenantTx } from "@passround/domain";
import { accountFor, buildUserOp, ensureSponsored, serializeOp } from "./ops.ts";
import { GiftError, nowOf, type GiftChannel, type GiftDeps } from "./types.ts";

/** bytes4 channel codes in identity commitments (PassroundTypes.sol, plus LINE and web). */
export const CHANNEL_CODES: Record<GiftChannel | "link", Hex> = {
  telegram: "0x54473031", // "TG01"
  discord: "0x44433031", // "DC01"
  slack: "0x534c3031", // "SL01"
  line: "0x4c4e3031", // "LN01"
  web: "0x57423031", // "WB01"
  link: "0x4c4b3031", // "LK01"
};

/** `GiftTerms.channel` values in the vault. */
export const VAULT_CHANNELS: Record<GiftChannel | "link", number> = {
  telegram: 1,
  discord: 2,
  slack: 3,
  line: 4,
  web: 5,
  link: 6,
};

export interface DraftInput {
  channel: GiftChannel;
  senderIdentity: string;
  chatRef?: string;
  ticker: string;
  shares: string;
  audience: { kind: "person" | "chat" | "link"; platformUserId?: string };
  slots: number;
  message?: string;
  notBefore?: string;
  expiresInDays?: number;
  /** The sender's display name, shown on group gift cards (from the chat platform, at most 64 characters). */
  senderName?: string;
}

export interface DraftResult {
  giftId: Hex;
  giftCode: string;
  approvalId: string;
  approvalUrl: string;
  giftUrl: string;
  userOpHash: Hex;
  /** Only for link gifts: the secret that lets anyone holding the link claim. Shown once. */
  linkSecret: Hex | null;
  preview: {
    symbol: string;
    shares: string;
    sharesPerSlot: string;
    totalRaw: string;
    perSlotRaw: string;
    slots: number;
    notBefore: string;
    expiresAt: string;
  };
}

const APPROVAL_TTL_MS = 30 * 60 * 1000;
const PAST_SKEW_MS = 60 * 1000;
const DEFAULT_DAYS = 7;

const randomId = (bytes: number) => randomBytes(bytes).toString("base64url");

/** `keccak256(abi.encode("chat", channelCode, chatRef, salt))`: names a chat without revealing it onchain. */
export function chatCommitment(channel: GiftChannel, chatRef: string, salt: Hex): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "string" }, { type: "bytes4" }, { type: "string" }, { type: "bytes32" }],
      ["chat", CHANNEL_CODES[channel], chatRef, salt],
    ),
  );
}

export function linkCommitment(secret: Hex): Hex {
  return keccak256(secret);
}

function audienceOf(d: GiftDeps, input: DraftInput): { commitment: Hex; secret: Hex | null } {
  switch (input.audience.kind) {
    case "person": {
      const id = input.audience.platformUserId?.trim();
      if (!id) throw new GiftError("INVALID_REQUEST", "a gift to one person needs their platform user id");
      return { commitment: identityCommitment(CHANNEL_CODES[input.channel], id, d.identitySalt), secret: null };
    }
    case "chat": {
      const chat = input.chatRef?.trim();
      if (!chat) throw new GiftError("INVALID_REQUEST", "a gift to a chat needs the chat reference");
      return { commitment: chatCommitment(input.channel, chat, d.identitySalt), secret: null };
    }
    case "link": {
      const secret = toHex(randomBytes(32));
      return { commitment: linkCommitment(secret), secret };
    }
  }
}

function windowOf(d: GiftDeps, input: DraftInput): { notBefore: Date; notBeforeArg: bigint; expiresAt: Date } {
  const now = nowOf(d);
  let notBefore = now;
  if (input.notBefore) {
    const t = new Date(input.notBefore);
    if (t.getTime() < now.getTime() - PAST_SKEW_MS) throw new GiftError("BAD_WINDOW", "the unlock time is in the past");
    if (t.getTime() > now.getTime()) notBefore = t;
  }
  const days = input.expiresInDays ?? DEFAULT_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > 30)
    throw new GiftError("BAD_WINDOW", "a gift expires 1 to 30 days after it unlocks");
  const expiresAt = new Date(notBefore.getTime() + days * 86_400_000);
  const notBeforeArg = notBefore === now ? 0n : BigInt(Math.floor(notBefore.getTime() / 1000));
  return { notBefore, notBeforeArg, expiresAt };
}

async function checkCaps(d: GiftDeps, asset: Address, sender: Address, perSlot: bigint, total: bigint) {
  const read = (functionName: string, args: readonly unknown[]) =>
    d.publicClient.readContract({
      address: d.addresses.vault,
      abi: PassroundVaultArtifact.abi,
      functionName: functionName as never,
      args: args as never,
    });
  if ((await read("fundingPaused", [])) as boolean) throw new GiftError("FUNDING_PAUSED", "new gifts are paused");
  const cfg = (await read("assetConfig", [asset])) as {
    enabled: boolean;
    maxPerSlot: bigint;
    maxGiftTotal: bigint;
    maxSenderOpen: bigint;
    maxAssetOpen: bigint;
  };
  if (!cfg.enabled) throw new GiftError("ASSET_DISABLED", "this stock is not accepted for gifts right now");
  const senderOpen = (await read("senderOpen", [sender, asset])) as bigint;
  const assetOpen = (await read("openAmount", [asset])) as bigint;
  if (perSlot > cfg.maxPerSlot) throw new GiftError("CAP_EXCEEDED", "each slot is above the per-slot limit");
  if (total > cfg.maxGiftTotal) throw new GiftError("CAP_EXCEEDED", "the gift is above the per-gift limit");
  if (senderOpen + total > cfg.maxSenderOpen)
    throw new GiftError("CAP_EXCEEDED", "your open gifts would go above your limit");
  if (assetOpen + total > cfg.maxAssetOpen)
    throw new GiftError("CAP_EXCEEDED", "this stock's gift limit is full right now; try a smaller gift later");
}

/** Validates a gift command and prepares the sender's approval. Nothing moves until the sender signs. */
export async function createGiftDraft(d: GiftDeps, input: DraftInput): Promise<DraftResult> {
  const asset = d.assets.bySymbol(input.ticker);
  if (!asset) throw new GiftError("UNKNOWN_TICKER", `unknown stock ${input.ticker}`);
  const sender = await d.senders.accountFor(input.channel, input.senderIdentity);
  if (!sender) throw new GiftError("UNKNOWN_SENDER", "set up your Passround account before giving", 403);
  const message = input.message?.trim() || null;
  if (message && [...message].length > 140)
    throw new GiftError("INVALID_REQUEST", "the message is over 140 characters");

  const multiplier = await asset.multiplier();
  const uiRaw = parseShares(input.shares);
  const totalWanted = fromUIAmount(uiRaw, multiplier);
  let split: { perSlot: bigint; pulled: bigint };
  try {
    split = splitRaw(totalWanted, input.slots);
  } catch {
    throw new GiftError("AMOUNT_TOO_SMALL", "the amount is too small to split into that many slots");
  }
  await checkCaps(d, asset.address, sender.account, split.perSlot, split.pulled);

  const { notBefore, notBeforeArg, expiresAt } = windowOf(d, input);
  const audience = audienceOf(d, input);
  const salt = toHex(randomBytes(32));
  const terms: GiftTerms = {
    asset: asset.address,
    amountPerSlot: split.perSlot,
    slots: input.slots,
    notBefore: notBeforeArg,
    expiresAt: BigInt(Math.floor(expiresAt.getTime() / 1000)),
    audience: audience.commitment,
    messageHash: message ? keccak256(toBytes(message)) : zeroHash,
    salt,
    channel: VAULT_CHANNELS[input.audience.kind === "link" ? "link" : input.channel],
  };
  const id = computeGiftId(d.chainId, d.addresses.vault, sender.account, terms);
  const account = await accountFor(d, sender.key);
  if (account.address.toLowerCase() !== sender.account.toLowerCase())
    throw new GiftError("UNKNOWN_SENDER", "the sender's passkey does not match their account", 409);
  await ensureSponsored(d, sender.account);
  const callData = giftFundingCallData(d.addresses.vault, terms, d.builderCode);
  const { op, hash } = await buildUserOp(d, sender.account, account.initCode, callData);

  const giftCode = randomId(9);
  const approvalId = randomId(16);
  await withTenantTx(d.pool, d.tenantId, async (c) => {
    await c.query(
      `INSERT INTO gifts (tenant_id, gift_id, gift_code, sender_account, asset, asset_symbol, amount_per_slot_raw,
         slots, not_before, expires_at, audience_kind, audience_commitment, message, channel, chat_ref, salt, status,
         sender_ref, sender_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'DRAFT',$17,$18)`,
      [
        d.tenantId,
        id,
        giftCode,
        sender.account,
        asset.address,
        asset.symbol,
        split.perSlot.toString(),
        input.slots,
        notBefore,
        expiresAt,
        input.audience.kind,
        audience.commitment,
        message,
        input.channel.toUpperCase(),
        input.chatRef ?? null,
        salt,
        input.senderIdentity,
        input.senderName ? [...input.senderName].slice(0, 64).join("") : null,
      ],
    );
    await c.query(
      `INSERT INTO gift_approvals (tenant_id, approval_id, gift_id, kind, user_op, user_op_hash, state, expires_at)
       VALUES ($1,$2,$3,'FUND',$4,$5,'PENDING',$6)`,
      [
        d.tenantId,
        approvalId,
        id,
        JSON.stringify(serializeOp(op)),
        hash,
        new Date(nowOf(d).getTime() + APPROVAL_TTL_MS),
      ],
    );
  });
  d.log?.("gift.draft", { giftId: id, slots: input.slots, asset: asset.symbol });

  const toShares = (raw: bigint) => formatUnits(toUIAmount(raw, multiplier), 8);
  const base = d.publicBaseUrl.replace(/\/$/, "");
  return {
    giftId: id,
    giftCode,
    approvalId,
    approvalUrl: `${base}/a/${approvalId}`,
    giftUrl: `${base}/g/${giftCode}${audience.secret ? `#s=${audience.secret.slice(2)}` : ""}`,
    userOpHash: hash,
    linkSecret: audience.secret,
    preview: {
      symbol: asset.symbol,
      shares: toShares(split.pulled),
      sharesPerSlot: toShares(split.perSlot),
      totalRaw: split.pulled.toString(),
      perSlotRaw: split.perSlot.toString(),
      slots: input.slots,
      notBefore: notBefore.toISOString(),
      expiresAt: expiresAt.toISOString(),
    },
  };
}
