// Canonical PaymentIntent journal (FR-01, FR-07, INV-01, INV-12).
// One authenticated source event yields at most one intent; every state change is a guarded,
// event-backed transition committed atomically with its outbox notification.
import { getAddress, zeroAddress, type Address, type Hex } from "viem";
import type pg from "pg";
import {
  ALIAS_PREFIX,
  ALIAS_PREFIXES_RE,
  CHANNEL_CODES,
  DomainError,
  MODES,
  SCHEMA_VERSION,
  type Channel,
} from "./codes.ts";

const RAW_ADDRESS_ALIAS = new RegExp(`^(?:${ALIAS_PREFIXES_RE}):evm:(0x[0-9a-f]{40})$`);
import { bufToHex, hexToBuf, withTenantTx, type Tx } from "./db.ts";
import { computeOperationDigest, type OperationTerms } from "./digest.ts";
import {
  appendMappingVersion,
  getMapping,
  registerParty,
  resolveAlias,
  storeIdentity,
  type MappingStatus,
  type RecipientMapping,
} from "./identity.ts";
import { USERNAME_ALIAS, walletOfUsername } from "./usernames.ts";
import { ALWAYS_RESERVED_ALIAS, provenOwnerOf } from "./recipients.ts";
import { isTrusted } from "./trusted.ts";
import { DOMAINS, TenantKeys, type KeyMaterial } from "./keys.ts";
import { validatePaymentRequest, type RequestIssue } from "./request.ts";
import { assertTransition, TERMINAL_STATES, type IntentState } from "./state-machine.ts";

export interface DeploymentConfig {
  chainId: bigint;
  vault: Address;
  bindingRegistry: Address;
  /** The lifted single-asset field (M03 replaces it with the per-asset allowlist). */
  usdc: Address;
  /** Symbol and decimals of that asset, for display and parsing. */
  asset: import("./money.ts").AssetUnits;
  /**
   * Channel codes the configured vault accepts, read from `vault_channels` and checked onchain at startup
   * (DR-0010). Omitted means the V1 vault: Telegram and iMessage only.
   */
  vaultChannelCodes?: readonly Hex[];
}

export interface ChannelCommand {
  tenantId: string;
  adapterAccountId: string;
  channel: Channel;
  /** Provider event identity (Telegram update_id, iMessage message UUID). Raw; hashed before storage. */
  sourceEventId: string;
  sourceMessageId: string;
  conversationRef: string;
  /**
   * Where status receipts go, when not the conversation itself. Telegram sends a group request's receipts
   * to the sender's private chat with the bot, so amounts and progress are not posted to the group.
   */
  deliveryRef?: string;
  senderPlatformId: string;
  command: "PAY";
  provenance: "EXPLICIT_COMMAND" | "MODEL_PREFILL";
  /** Untrusted payload; validated strictly. */
  payload: unknown;
}

export interface IntentRecord {
  tenantId: string;
  intentId: Hex;
  operationDigest: Hex;
  schemaVersion: number;
  mode: "DIRECT" | "CLAIM" | "RESERVE" | "TRANSFER";
  channel: Channel;
  adapterAccountId: string;
  terms: OperationTerms;
  sourceEventIdHash: Hex;
  senderPlatformIdHash: Hex;
  recipientMappingId: string;
  semanticFingerprint: Hex;
  possibleDuplicateOf: Hex | null;
  supersedesIntentId: Hex | null;
  provenance: "EXPLICIT_COMMAND" | "MODEL_PREFILL";
  state: IntentState;
  rowVersion: number;
  signedUserOperationHash: Hex | null;
  settlementTxHash: Hex | null;
  deliveryTargetId: bigint | null;
  createdAt: Date;
  updatedAt: Date;
}

export type AcceptResult =
  | { kind: "ACCEPTED"; intent: IntentRecord; invitationId?: string }
  | { kind: "DUPLICATE"; intent: IntentRecord | null; outcome: string; detail: Record<string, unknown> }
  | { kind: "REJECTED_INPUT"; reason: string; issues: RequestIssue[] }
  | { kind: "UNLINKED_RECIPIENT"; recipientAlias: string; mappingId: string | null; detail: Record<string, unknown> };

export interface JournalDeps {
  pool: pg.Pool;
  keys: KeyMaterial;
  deployment: DeploymentConfig;
  /** Deterministic policy snapshot digest for the request (M03 supplies the evaluator). */
  policyDigest: (ctx: { tenantId: string; amount: bigint; mode: number; c: Tx }) => Hex | Promise<Hex>;
  now?: () => Date;
  /** Creates the unfunded invitation for an unlinked recipient inside the acceptance transaction (M03). */
  onUnlinkedRecipient?: (
    c: Tx,
    keys: TenantKeys,
    ctx: { pending: PendingRequestContext; mappingId: string },
  ) => Promise<Record<string, unknown>>;
  /** Fault-injection seam for crash tests; never set in production wiring. */
  faults?: { beforeCommit?: () => Promise<void> | void };
  /**
   * What a request to a recipient with no wallet creates. INVITE_THEN_CLAIM (default): only an unfunded
   * invitation; a CLAIM intent follows the confirmed binding. RESERVE (DR-0003): a RESERVE intent the sender
   * funds now plus the invitation; the sender later releases to the bound wallet.
   */
  unlinkedRecipientMode?: "INVITE_THEN_CLAIM" | "RESERVE";
}

// ----------------------------------------------------------------- reading

type IntentRow = Record<string, unknown> & {
  tenant_id: string;
  intent_id: Buffer;
  operation_digest: Buffer;
  schema_version: number;
  mode: number;
  channel: Channel;
  channel_code: Buffer;
  adapter_account_id: string;
  tenant_commitment: Buffer;
  adapter_account_commitment: Buffer;
  conversation_hash: Buffer;
  source_message_id_hash: Buffer;
  source_event_id_hash: Buffer;
  sender_platform_id_hash: Buffer;
  sender_wallet: Buffer;
  recipient_commitment: Buffer;
  recipient_mapping_id: string;
  recipient_mapping_version: string;
  recipient_wallet: Buffer;
  asset: Buffer;
  amount_minor: string;
  purpose_digest: Buffer;
  chain_id: string;
  vault: Buffer;
  binding_registry: Buffer;
  nonce: Buffer;
  expires_at_unix: string;
  policy_digest: Buffer;
  semantic_fingerprint: Buffer;
  possible_duplicate_of: Buffer | null;
  supersedes_intent_id: Buffer | null;
  provenance: "EXPLICIT_COMMAND" | "MODEL_PREFILL";
  state: IntentState;
  row_version: number;
  signed_user_operation_hash: Buffer | null;
  settlement_tx_hash: Buffer | null;
  delivery_target_id: string | null;
  created_at: Date;
  updated_at: Date;
};

export function rowToIntent(r: IntentRow): IntentRecord {
  const a = (b: Buffer) => getAddress(bufToHex(b));
  return {
    tenantId: r.tenant_id,
    intentId: bufToHex(r.intent_id),
    operationDigest: bufToHex(r.operation_digest),
    schemaVersion: r.schema_version,
    mode: r.mode === 0 ? "DIRECT" : r.mode === 2 ? "RESERVE" : r.mode === 3 ? "TRANSFER" : "CLAIM",
    channel: r.channel,
    adapterAccountId: r.adapter_account_id,
    terms: {
      version: r.schema_version,
      chainId: BigInt(r.chain_id),
      vault: a(r.vault),
      bindingRegistry: a(r.binding_registry),
      tenantCommitment: bufToHex(r.tenant_commitment),
      adapterAccountCommitment: bufToHex(r.adapter_account_commitment),
      channelCode: bufToHex(r.channel_code),
      conversationHash: bufToHex(r.conversation_hash),
      sourceMessageIdHash: bufToHex(r.source_message_id_hash),
      sender: a(r.sender_wallet),
      recipientCommitment: bufToHex(r.recipient_commitment),
      recipientMappingVersion: BigInt(r.recipient_mapping_version),
      recipient: a(r.recipient_wallet),
      asset: a(r.asset),
      amount: BigInt(r.amount_minor),
      purposeDigest: bufToHex(r.purpose_digest),
      mode: r.mode,
      expiresAt: BigInt(r.expires_at_unix),
      nonce: bufToHex(r.nonce),
      policyDigest: bufToHex(r.policy_digest),
    },
    sourceEventIdHash: bufToHex(r.source_event_id_hash),
    senderPlatformIdHash: bufToHex(r.sender_platform_id_hash),
    recipientMappingId: r.recipient_mapping_id,
    semanticFingerprint: bufToHex(r.semantic_fingerprint),
    possibleDuplicateOf: r.possible_duplicate_of ? bufToHex(r.possible_duplicate_of) : null,
    supersedesIntentId: r.supersedes_intent_id ? bufToHex(r.supersedes_intent_id) : null,
    provenance: r.provenance,
    state: r.state,
    rowVersion: r.row_version,
    signedUserOperationHash: r.signed_user_operation_hash ? bufToHex(r.signed_user_operation_hash) : null,
    settlementTxHash: r.settlement_tx_hash ? bufToHex(r.settlement_tx_hash) : null,
    deliveryTargetId: r.delivery_target_id ? BigInt(r.delivery_target_id) : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function getIntent(
  c: Tx,
  tenantId: string,
  intentId: Hex,
  forUpdate = false,
): Promise<IntentRecord | null> {
  const r = await c.query<IntentRow>(
    `SELECT * FROM payment_intents WHERE tenant_id = $1 AND intent_id = $2${forUpdate ? " FOR UPDATE" : ""}`,
    [tenantId, hexToBuf(intentId)],
  );
  return r.rows[0] ? rowToIntent(r.rows[0]) : null;
}

export interface IntentEvent {
  eventSequence: number;
  eventType: string;
  fromState: IntentState | null;
  toState: IntentState;
  reasonCode: string | null;
  actor: string;
  payload: Record<string, unknown>;
  createdAt: Date;
}

export async function getIntentEvents(c: Tx, tenantId: string, intentId: Hex): Promise<IntentEvent[]> {
  const r = await c.query(
    `SELECT event_sequence, event_type, from_state, to_state, reason_code, actor, payload, created_at
     FROM intent_events WHERE tenant_id = $1 AND intent_id = $2 ORDER BY event_sequence`,
    [tenantId, hexToBuf(intentId)],
  );
  return r.rows.map((e) => ({
    eventSequence: e.event_sequence,
    eventType: e.event_type,
    fromState: e.from_state,
    toState: e.to_state,
    reasonCode: e.reason_code,
    actor: e.actor,
    payload: e.payload,
    createdAt: e.created_at,
  }));
}

// ------------------------------------------------------------ transitions

/** Canonical, PII-free status projection carried by outbox messages (INV-09). */
export function projection(intent: IntentRecord, eventSequence: number) {
  return {
    schema: 1,
    intentId: intent.intentId,
    state: intent.state,
    mode: intent.mode,
    amountMinor: intent.terms.amount.toString(),
    asset: "USDC",
    expiresAt: intent.terms.expiresAt.toString(),
    eventSequence,
  };
}

async function enqueueStatus(c: Tx, intent: IntentRecord, eventSequence: number, dedupeSuffix = ""): Promise<void> {
  await c.query(
    `INSERT INTO outbox_messages (tenant_id, intent_id, event_sequence, channel, adapter_account_id, delivery_target_id, dedupe_key, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`,
    [
      intent.tenantId,
      hexToBuf(intent.intentId),
      eventSequence,
      intent.channel,
      intent.adapterAccountId,
      intent.deliveryTargetId?.toString() ?? null,
      `${intent.intentId}:${eventSequence}:${intent.channel}${dedupeSuffix}`,
      JSON.stringify(projection(intent, eventSequence)),
    ],
  );
}

/** States not posted to chat by default: DRAFT already carries the approve button; the rest are in-flight steps. */
export const QUIET_STATES: ReadonlySet<IntentState> = new Set([
  "APPROVAL_REQUIRED",
  "AUTHORIZED",
  "SUBMITTING",
  "SUBMITTED",
]);

export interface TransitionInput {
  to: IntentState;
  eventType: string;
  actor: string;
  reasonCode?: string;
  payload?: Record<string, unknown>;
  expectedVersion?: number;
  signedUserOperationHash?: Hex;
  settlementTxHash?: Hex;
  notify?: boolean;
}

/**
 * The only way to change an intent. Locks the row, checks the edge in code (and again in the
 * database trigger), advances row_version by one, appends the event and enqueues the outbox
 * message in the caller's transaction.
 */
export async function transitionIntent(
  c: Tx,
  tenantId: string,
  intentId: Hex,
  t: TransitionInput,
): Promise<IntentRecord> {
  const cur = await getIntent(c, tenantId, intentId, true);
  if (!cur) throw new DomainError("NOT_FOUND", "intent not found");
  if (t.expectedVersion !== undefined && t.expectedVersion !== cur.rowVersion) {
    throw new DomainError("VERSION_CONFLICT", `intent is at version ${cur.rowVersion}`, {
      resourceVersion: cur.rowVersion,
    });
  }
  assertTransition(cur.state, t.to);
  const next = cur.rowVersion + 1;
  await c.query(
    `INSERT INTO intent_events (tenant_id, intent_id, event_sequence, event_type, from_state, to_state, reason_code, actor, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      tenantId,
      hexToBuf(intentId),
      next,
      t.eventType,
      cur.state,
      t.to,
      t.reasonCode ?? null,
      t.actor,
      JSON.stringify(t.payload ?? {}),
    ],
  );
  const r = await c.query<IntentRow>(
    `UPDATE payment_intents SET state = $3, row_version = $4,
       signed_user_operation_hash = COALESCE($5, signed_user_operation_hash),
       settlement_tx_hash = COALESCE($6, settlement_tx_hash)
     WHERE tenant_id = $1 AND intent_id = $2 RETURNING *`,
    [
      tenantId,
      hexToBuf(intentId),
      t.to,
      next,
      t.signedUserOperationHash ? hexToBuf(t.signedUserOperationHash) : null,
      t.settlementTxHash ? hexToBuf(t.settlementTxHash) : null,
    ],
  );
  const updated = rowToIntent(r.rows[0]!);
  // Chat receipts carry states a person acts on or a final outcome. Transient steps (the approval page and
  // the console already show them live) are journaled but not posted, so a chat is not flooded.
  const notify = t.notify ?? !QUIET_STATES.has(t.to);
  if (notify) await enqueueStatus(c, updated, next);
  return updated;
}

/** Appends an evidence-only event without changing state (still advances the version, INV-12). */
export async function appendIntentEvidence(
  c: Tx,
  tenantId: string,
  intentId: Hex,
  e: { eventType: string; actor: string; reasonCode?: string; payload?: Record<string, unknown> },
): Promise<IntentRecord> {
  const cur = await getIntent(c, tenantId, intentId, true);
  if (!cur) throw new DomainError("NOT_FOUND", "intent not found");
  const next = cur.rowVersion + 1;
  await c.query(
    `INSERT INTO intent_events (tenant_id, intent_id, event_sequence, event_type, from_state, to_state, reason_code, actor, payload)
     VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8)`,
    [
      tenantId,
      hexToBuf(intentId),
      next,
      e.eventType,
      cur.state,
      e.reasonCode ?? null,
      e.actor,
      JSON.stringify(e.payload ?? {}),
    ],
  );
  const r = await c.query<IntentRow>(
    "UPDATE payment_intents SET row_version = $3 WHERE tenant_id = $1 AND intent_id = $2 RETURNING *",
    [tenantId, hexToBuf(intentId), next],
  );
  return rowToIntent(r.rows[0]!);
}

export async function rejectStaleIntent(c: Tx, tenantId: string, intentId: Hex, reason: string): Promise<void> {
  await transitionIntent(c, tenantId, intentId, {
    to: "REJECTED",
    eventType: "APPROVAL_INVALIDATED",
    actor: "system:mapping-freshness",
    reasonCode: reason,
  });
}

/** Appends a new mapping version and invalidates stale unexecuted intents atomically (INV-11). */
export async function changeRecipientMapping(
  pool: pg.Pool,
  material: KeyMaterial,
  tenantId: string,
  mappingId: string,
  next: { status: MappingStatus; wallet?: Address | null; reason: string; expectedVersion?: bigint },
) {
  const keys = new TenantKeys(material, tenantId);
  return withTenantTx(pool, tenantId, (c) =>
    appendMappingVersion(c, keys, mappingId, next, (tx, id, reason) => rejectStaleIntent(tx, tenantId, id, reason)),
  );
}

// ------------------------------------------------------------- acceptance

async function recordObservation(c: Tx, cmd: ChannelCommand, sourceEventIdHash: Hex, duplicate: boolean) {
  await c.query(
    `INSERT INTO channel_event_observations (tenant_id, adapter_account_id, source_event_id_hash, duplicate)
     VALUES ($1, $2, $3, $4)`,
    [cmd.tenantId, cmd.adapterAccountId, hexToBuf(sourceEventIdHash), duplicate],
  );
}

async function insertChannelEvent(
  c: Tx,
  cmd: ChannelCommand,
  sourceEventIdHash: Hex,
  outcome: "INTENT_CREATED" | "REJECTED_INPUT" | "UNLINKED_RECIPIENT",
  detail: Record<string, unknown>,
  intentId: Hex | null,
  deliveryTargetId: bigint | null,
) {
  await c.query(
    `INSERT INTO channel_events (tenant_id, adapter_account_id, source_event_id_hash, command, outcome, outcome_detail, intent_id, delivery_target_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      cmd.tenantId,
      cmd.adapterAccountId,
      hexToBuf(sourceEventIdHash),
      cmd.command,
      outcome,
      JSON.stringify(detail),
      intentId ? hexToBuf(intentId) : null,
      deliveryTargetId?.toString() ?? null,
    ],
  );
  await recordObservation(c, cmd, sourceEventIdHash, false);
}

/**
 * Accepts one authenticated channel command. Concurrent and repeated deliveries of the same
 * source event are serialized by a transaction-scoped advisory lock and resolve to the first
 * committed outcome; the database uniqueness constraints are the second, independent layer.
 */
export async function acceptChannelCommand(deps: JournalDeps, cmd: ChannelCommand): Promise<AcceptResult> {
  const keys = new TenantKeys(deps.keys, cmd.tenantId);
  const now = deps.now?.() ?? new Date();
  const nowUnix = BigInt(Math.floor(now.getTime() / 1000));
  const sourceEventIdHash = keys.commit(DOMAINS.sourceEvent, cmd.adapterAccountId, cmd.sourceEventId);

  return withTenantTx(deps.pool, cmd.tenantId, async (c) => {
    const acct = await c.query<{ channel: Channel; adapter_account_commitment: Buffer; status: string }>(
      "SELECT channel, adapter_account_commitment, status FROM adapter_accounts WHERE tenant_id = $1 AND adapter_account_id = $2",
      [cmd.tenantId, cmd.adapterAccountId],
    );
    const account = acct.rows[0];
    if (!account || account.status !== "ACTIVE" || account.channel !== cmd.channel) {
      // Invalid channel identity: nothing is recorded under a tenant the adapter cannot prove.
      throw new DomainError("UNSUPPORTED_CHANNEL_ACTION", "adapter account is not valid for this tenant and channel");
    }

    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${cmd.tenantId}:${sourceEventIdHash}`]);
    const existing = await c.query<{
      outcome: string;
      outcome_detail: Record<string, unknown>;
      intent_id: Buffer | null;
    }>(
      `SELECT outcome, outcome_detail, intent_id FROM channel_events
       WHERE tenant_id = $1 AND adapter_account_id = $2 AND source_event_id_hash = $3`,
      [cmd.tenantId, cmd.adapterAccountId, hexToBuf(sourceEventIdHash)],
    );
    if (existing.rows[0]) {
      const row = existing.rows[0];
      await recordObservation(c, cmd, sourceEventIdHash, true);
      const intent = row.intent_id ? await getIntent(c, cmd.tenantId, bufToHex(row.intent_id)) : null;
      return { kind: "DUPLICATE", intent, outcome: row.outcome, detail: row.outcome_detail };
    }

    const v = validatePaymentRequest(cmd.payload, nowUnix);
    if (!v.ok) {
      await insertChannelEvent(
        c,
        cmd,
        sourceEventIdHash,
        "REJECTED_INPUT",
        { kind: v.kind, issues: v.issues },
        null,
        null,
      );
      return { kind: "REJECTED_INPUT", reason: v.kind, issues: v.issues };
    }
    let req = v.value;

    const senderAlias = `${ALIAS_PREFIX[cmd.channel]}:id:${cmd.senderPlatformId}`;
    const sender = await resolveAlias(c, keys, senderAlias);
    if (!sender || sender.status !== "ACTIVE" || !sender.wallet) {
      const issues: RequestIssue[] = [{ field: "sender", code: "MISSING" }];
      await insertChannelEvent(
        c,
        cmd,
        sourceEventIdHash,
        "REJECTED_INPUT",
        { kind: "SENDER_UNBOUND", issues },
        null,
        null,
      );
      return { kind: "REJECTED_INPUT", reason: "SENDER_UNBOUND", issues };
    }

    // DR-0012: a username pays the wallet its owner proved with a passkey, as a direct transfer (DR-0007).
    const userRef = USERNAME_ALIAS.exec(req.recipientAlias);
    if (userRef) {
      const wallet = await walletOfUsername(c, cmd.tenantId, userRef[2]!);
      if (!wallet) {
        const issues: RequestIssue[] = [{ field: "recipientAlias", code: "UNKNOWN_USERNAME" }];
        await insertChannelEvent(
          c,
          cmd,
          sourceEventIdHash,
          "REJECTED_INPUT",
          { kind: "UNKNOWN_USERNAME", issues },
          null,
          null,
        );
        return { kind: "REJECTED_INPUT", reason: "UNKNOWN_USERNAME", issues };
      }
      req = { ...req, recipientAlias: `${userRef[1]}:evm:${wallet.toLowerCase()}` };
    }

    // DR-0032: another app's username (`tg:@`, `dc:@`, `ig:@`, `xc:@`) or a phone number (`wa:id:`) is always a
    // reservation the sender releases, even when that identity already has a wallet.
    const alwaysReserved = ALWAYS_RESERVED_ALIAS.test(req.recipientAlias);
    let recipient = await resolveAlias(c, keys, req.recipientAlias);
    if (alwaysReserved) {
      // DR-0032: the sender's own chat identity, or a username one of the sender's chats proved, is a self-payment.
      // Without this, paying your own Telegram name from Slack reserves money only a refund can bring back.
      const proven = await provenOwnerOf(c, keys, req.recipientAlias);
      const own = (w: Address | null | undefined) => !!w && getAddress(w) === getAddress(sender.wallet!);
      if ((recipient?.status === "ACTIVE" && own(recipient.wallet)) || own(proven?.wallet)) {
        const issues: RequestIssue[] = [{ field: "recipientAlias", code: "AMBIGUOUS_RECIPIENT" }];
        await insertChannelEvent(
          c,
          cmd,
          sourceEventIdHash,
          "REJECTED_INPUT",
          { kind: "SELF_PAYMENT", issues },
          null,
          null,
        );
        return { kind: "REJECTED_INPUT", reason: "SELF_PAYMENT", issues };
      }
    }
    // DR-0033: an identity whose current wallet the sender trusted at a passkey-signed release is paid directly to that
    // wallet, at that binding version. Any binding change since then ends the trust and the payment is reserved.
    const trusted = alwaysReserved && !!recipient && (await isTrusted(c, cmd.tenantId, sender.wallet, recipient));
    // A chat username or phone number nobody has registered yet becomes an UNLINKED party, so the invitation
    // path can run (FR-04). Registration stores only the encrypted alias and its commitment; no wallet is
    // bound until the authenticated recipient accepts and the registry confirms the binding.
    if (
      !recipient &&
      deps.onUnlinkedRecipient &&
      (alwaysReserved ||
        /^tg:@[a-z0-9_]{5,32}$/.test(req.recipientAlias) ||
        /^im:h:[0-9a-f]{32}$/.test(req.recipientAlias) ||
        RAW_ADDRESS_ALIAS.test(req.recipientAlias))
    ) {
      recipient = await registerParty(c, keys, req.recipientAlias, {
        status: "UNLINKED",
        reason: "first payment request",
      });
    }
    const channelCode = CHANNEL_CODES[cmd.channel];
    const pending: PendingRequestContext = {
      tenantId: cmd.tenantId,
      adapterAccountId: cmd.adapterAccountId,
      channel: cmd.channel,
      adapterAccountCommitment: bufToHex(account.adapter_account_commitment),
      conversationHash: keys.commit(DOMAINS.conversation, channelCode, cmd.conversationRef),
      sourceMessageIdHash: keys.commit(DOMAINS.sourceMessage, channelCode, cmd.conversationRef, cmd.sourceMessageId),
      sourceEventIdHash,
      senderPlatformIdHash: keys.commit(DOMAINS.senderPlatform, channelCode, cmd.senderPlatformId),
      purposeDigest: keys.commit(DOMAINS.purpose, req.purpose),
      senderWallet: sender.wallet,
      senderMappingId: sender.mappingId,
      amountMinor: req.amountMinor,
      expiresAtUnix: req.expiresAtUnix,
      modePreference: req.modePreference,
      provenance: cmd.provenance,
      deliveryTargetId: null,
    };
    await storeIdentity(c, keys, "CONVERSATION", cmd.conversationRef);
    await storeIdentity(c, keys, "SOURCE_MESSAGE", `${cmd.conversationRef}#${cmd.sourceMessageId}`);
    await storeIdentity(c, keys, "SENDER", senderAlias);
    pending.deliveryTargetId = await storeIdentity(
      c,
      keys,
      "DELIVERY_TARGET",
      `${cmd.channel}:${cmd.deliveryRef ?? cmd.conversationRef}`,
    );

    const rawAddress = RAW_ADDRESS_ALIAS.exec(req.recipientAlias);
    if (rawAddress && recipient && recipient.status !== "ACTIVE") {
      // DR-0007: the sender typed this exact address and approves it with a passkey; there is no binding.
      if (getAddress(rawAddress[1]!) === getAddress(sender.wallet)) {
        const issues: RequestIssue[] = [{ field: "recipientAlias", code: "AMBIGUOUS_RECIPIENT" }];
        await insertChannelEvent(
          c,
          cmd,
          sourceEventIdHash,
          "REJECTED_INPUT",
          { kind: "SELF_PAYMENT", issues },
          null,
          null,
        );
        return { kind: "REJECTED_INPUT", reason: "SELF_PAYMENT", issues };
      }
      const intent = await insertCanonicalIntent(c, keys, deps, {
        pending,
        recipient: { ...recipient, wallet: getAddress(rawAddress[1]!) },
        mode: MODES.TRANSFER,
        nonceRevision: "rev1",
        actor: `adapter:${cmd.adapterAccountId}`,
      });
      await insertChannelEvent(
        c,
        cmd,
        sourceEventIdHash,
        "INTENT_CREATED",
        {},
        intent.intentId,
        pending.deliveryTargetId,
      );
      await deps.faults?.beforeCommit?.();
      return { kind: "ACCEPTED", intent };
    }
    if (
      deps.unlinkedRecipientMode === "RESERVE" &&
      deps.onUnlinkedRecipient &&
      recipient &&
      (recipient.status === "UNLINKED" || (alwaysReserved && !trusted && recipient.status === "ACTIVE"))
    ) {
      // DR-0003: the sender reserves now; nobody can receive until the sender releases to a wallet the
      // registry binds to this identity. The invitation lets the recipient bind one.
      const intent = await insertCanonicalIntent(c, keys, deps, {
        pending,
        recipient,
        mode: MODES.RESERVE,
        nonceRevision: "rev1",
        actor: `adapter:${cmd.adapterAccountId}`,
      });
      if (recipient.status === "ACTIVE") {
        // DR-0032: the identity already has a bound wallet, so there is nothing to invite. Once the reservation
        // is funded it becomes RELEASABLE and the sender confirms that wallet (reconciler, DR-0003).
        await insertChannelEvent(
          c,
          cmd,
          sourceEventIdHash,
          "INTENT_CREATED",
          {},
          intent.intentId,
          pending.deliveryTargetId,
        );
        await deps.faults?.beforeCommit?.();
        return { kind: "ACCEPTED", intent };
      }
      const detail = await deps.onUnlinkedRecipient(c, keys, { pending, mappingId: recipient.mappingId });
      const invitationId = String(detail.invitationId);
      await c.query("UPDATE recipient_invitations SET intent_id = $3 WHERE tenant_id = $1 AND invitation_id = $2", [
        cmd.tenantId,
        invitationId,
        hexToBuf(intent.intentId),
      ]);
      await insertChannelEvent(
        c,
        cmd,
        sourceEventIdHash,
        "INTENT_CREATED",
        { invitationId },
        intent.intentId,
        pending.deliveryTargetId,
      );
      await deps.faults?.beforeCommit?.();
      return { kind: "ACCEPTED", intent, invitationId };
    }
    if (!recipient || recipient.status !== "ACTIVE" || !recipient.wallet) {
      // No economic intent exists before a confirmed wallet binding (FR-04). An optional hook
      // creates the unfunded invitation atomically with the channel event.
      const detail: Record<string, unknown> = {
        mappingId: recipient?.mappingId ?? null,
        status: recipient?.status ?? "UNKNOWN_ALIAS",
      };
      if (deps.onUnlinkedRecipient && recipient) {
        Object.assign(detail, await deps.onUnlinkedRecipient(c, keys, { pending, mappingId: recipient.mappingId }));
      }
      await insertChannelEvent(c, cmd, sourceEventIdHash, "UNLINKED_RECIPIENT", detail, null, pending.deliveryTargetId);
      return {
        kind: "UNLINKED_RECIPIENT",
        recipientAlias: req.recipientAlias,
        mappingId: recipient?.mappingId ?? null,
        detail,
      };
    }
    if (recipient.wallet === sender.wallet) {
      const issues: RequestIssue[] = [{ field: "recipientAlias", code: "AMBIGUOUS_RECIPIENT" }];
      await insertChannelEvent(
        c,
        cmd,
        sourceEventIdHash,
        "REJECTED_INPUT",
        { kind: "SELF_PAYMENT", issues },
        null,
        null,
      );
      return { kind: "REJECTED_INPUT", reason: "SELF_PAYMENT", issues };
    }

    const intent = await insertCanonicalIntent(c, keys, deps, {
      pending,
      recipient,
      mode: req.modePreference === "CLAIM" ? MODES.CLAIM : MODES.DIRECT,
      nonceRevision: "rev1",
      actor: `adapter:${cmd.adapterAccountId}`,
    });
    await insertChannelEvent(
      c,
      cmd,
      sourceEventIdHash,
      "INTENT_CREATED",
      {},
      intent.intentId,
      pending.deliveryTargetId,
    );
    await deps.faults?.beforeCommit?.();
    return { kind: "ACCEPTED", intent };
  });
}

/**
 * DR-0003: a funded reservation becomes RELEASABLE once its recipient identity has an ACTIVE wallet that is
 * not the sender's. Only the state changes; the sender still names and signs the exact wallet to release to.
 * Returns true when the intent moved.
 */
export async function markReleasableIfBound(c: Tx, tenantId: string, intentId: Hex, actor: string): Promise<boolean> {
  const intent = await getIntent(c, tenantId, intentId, true);
  if (!intent || intent.mode !== "RESERVE" || intent.state !== "RESERVED") return false;
  const m = await getMapping(c, tenantId, intent.recipientMappingId);
  if (!m || m.status !== "ACTIVE" || !m.wallet) return false;
  if (getAddress(m.wallet) === getAddress(intent.terms.sender)) return false;
  await transitionIntent(c, tenantId, intentId, {
    to: "RELEASABLE",
    eventType: "RECIPIENT_BOUND",
    actor,
    payload: {
      mappingVersion: m.version.toString(),
      walletFingerprint: `${m.wallet.slice(0, 6)}…${m.wallet.slice(-4)}`,
    },
  });
  return true;
}

/** Everything needed to build the canonical operation later, with raw identifiers already hashed. */
export interface PendingRequestContext {
  tenantId: string;
  adapterAccountId: string;
  channel: Channel;
  adapterAccountCommitment: Hex;
  conversationHash: Hex;
  sourceMessageIdHash: Hex;
  sourceEventIdHash: Hex;
  senderPlatformIdHash: Hex;
  purposeDigest: Hex;
  senderWallet: Address;
  amountMinor: bigint;
  expiresAtUnix: bigint;
  modePreference: "AUTO" | "DIRECT" | "CLAIM";
  provenance: "EXPLICIT_COMMAND" | "MODEL_PREFILL";
  deliveryTargetId: bigint | null;
  /** Sender's own recipient-mapping id at request time; re-checked before a deferred CLAIM intent is created (F-23). */
  senderMappingId?: string;
}

export function serializePending(p: PendingRequestContext): Record<string, string | null> {
  return {
    ...p,
    amountMinor: p.amountMinor.toString(),
    expiresAtUnix: p.expiresAtUnix.toString(),
    deliveryTargetId: p.deliveryTargetId?.toString() ?? null,
  } as unknown as Record<string, string | null>;
}

export function deserializePending(j: Record<string, string | null>): PendingRequestContext {
  return {
    ...(j as unknown as PendingRequestContext),
    amountMinor: BigInt(j.amountMinor!),
    expiresAtUnix: BigInt(j.expiresAtUnix!),
    deliveryTargetId: j.deliveryTargetId ? BigInt(j.deliveryTargetId) : null,
  };
}

/**
 * Builds the canonical operation terms, computes the digest and inserts the DRAFT intent with its
 * creation event and outbox projection. Used for direct channel requests and for CLAIM intents
 * created after an invitation's wallet binding is confirmed onchain.
 */
export async function insertCanonicalIntent(
  c: Tx,
  keys: TenantKeys,
  deps: Pick<JournalDeps, "deployment" | "policyDigest">,
  p: {
    pending: PendingRequestContext;
    recipient: RecipientMapping;
    mode: number;
    nonceRevision: string;
    actor: string;
    supersedesIntentId?: Hex | null;
  },
): Promise<IntentRecord> {
  const q = p.pending;
  const reserve = p.mode === MODES.RESERVE;
  const transfer = p.mode === MODES.TRANSFER;
  if (
    transfer
      ? !p.recipient.wallet || p.recipient.status === "ACTIVE" || p.recipient.status === "REVOKED"
      : reserve
        ? // DR-0032: an app username or phone number with a bound wallet is still reserved; the sender releases.
          p.recipient.status === "REVOKED"
        : p.recipient.status !== "ACTIVE" || !p.recipient.wallet
  ) {
    throw new DomainError(
      "MAPPING_UNVERIFIED",
      reserve ? "a reserved payment cannot go to a revoked recipient" : "recipient has no active confirmed binding",
    );
  }
  // A reservation names no wallet and no binding version; the sender chooses the wallet at release.
  const recipientWallet: Address = reserve ? zeroAddress : p.recipient.wallet!;
  // A direct transfer has no binding at all, so no binding version.
  const recipientVersion = reserve || transfer ? 0n : p.recipient.version;
  const channelCode = CHANNEL_CODES[q.channel];
  const terms: OperationTerms = {
    version: SCHEMA_VERSION,
    chainId: deps.deployment.chainId,
    vault: deps.deployment.vault,
    bindingRegistry: deps.deployment.bindingRegistry,
    tenantCommitment: keys.commit(DOMAINS.tenant, q.tenantId),
    adapterAccountCommitment: q.adapterAccountCommitment,
    channelCode,
    conversationHash: q.conversationHash,
    sourceMessageIdHash: q.sourceMessageIdHash,
    sender: q.senderWallet,
    recipientCommitment: p.recipient.recipientCommitment,
    recipientMappingVersion: recipientVersion,
    recipient: recipientWallet,
    asset: deps.deployment.usdc,
    amount: q.amountMinor,
    purposeDigest: q.purposeDigest,
    mode: p.mode,
    expiresAt: q.expiresAtUnix,
    // Deterministic nonce: a redelivery after a crash recomputes the same digest (second dedupe layer).
    nonce: keys.commit(DOMAINS.nonce, q.adapterAccountId, q.sourceEventIdHash, p.nonceRevision),
    policyDigest: await deps.policyDigest({ tenantId: q.tenantId, amount: q.amountMinor, mode: p.mode, c }),
  };
  const digest = computeOperationDigest(terms, { vaultChannelCodes: deps.deployment.vaultChannelCodes });
  const fingerprint = keys.commit(
    DOMAINS.fingerprint,
    q.senderWallet,
    p.recipient.recipientCommitment,
    q.amountMinor.toString(),
    deps.deployment.usdc,
    q.purposeDigest,
  );
  const dup = await c.query<{ intent_id: Buffer }>(
    `SELECT intent_id FROM payment_intents
     WHERE tenant_id = $1 AND semantic_fingerprint = $2 AND state <> ALL($3) AND created_at > now() - interval '24 hours'
     ORDER BY created_at LIMIT 1`,
    [q.tenantId, hexToBuf(fingerprint), [...TERMINAL_STATES]],
  );
  await c.query(
    `INSERT INTO payment_intents (
       tenant_id, intent_id, operation_digest, schema_version, mode, channel, channel_code, adapter_account_id,
       tenant_commitment, adapter_account_commitment, conversation_hash, source_message_id_hash, source_event_id_hash,
       sender_platform_id_hash, sender_wallet, recipient_commitment, recipient_mapping_id, recipient_mapping_version,
       recipient_wallet, asset, amount_minor, purpose_digest, chain_id, vault, binding_registry, nonce, expires_at_unix,
       policy_digest, semantic_fingerprint, possible_duplicate_of, supersedes_intent_id, provenance, delivery_target_id,
       state, row_version)
     VALUES ($1,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,'DRAFT',1)`,
    [
      q.tenantId,
      hexToBuf(digest),
      SCHEMA_VERSION,
      p.mode,
      q.channel,
      hexToBuf(channelCode),
      q.adapterAccountId,
      hexToBuf(terms.tenantCommitment),
      hexToBuf(terms.adapterAccountCommitment),
      hexToBuf(terms.conversationHash),
      hexToBuf(terms.sourceMessageIdHash),
      hexToBuf(q.sourceEventIdHash),
      hexToBuf(q.senderPlatformIdHash),
      hexToBuf(q.senderWallet),
      hexToBuf(p.recipient.recipientCommitment),
      p.recipient.mappingId,
      recipientVersion.toString(),
      hexToBuf(recipientWallet),
      hexToBuf(deps.deployment.usdc),
      q.amountMinor.toString(),
      hexToBuf(terms.purposeDigest),
      deps.deployment.chainId.toString(),
      hexToBuf(deps.deployment.vault),
      hexToBuf(deps.deployment.bindingRegistry),
      hexToBuf(terms.nonce),
      q.expiresAtUnix.toString(),
      hexToBuf(terms.policyDigest),
      hexToBuf(fingerprint),
      dup.rows[0]?.intent_id ?? null,
      p.supersedesIntentId ? hexToBuf(p.supersedesIntentId) : null,
      q.provenance,
      q.deliveryTargetId?.toString() ?? null,
    ],
  );
  await c.query(
    `INSERT INTO intent_events (tenant_id, intent_id, event_sequence, event_type, from_state, to_state, actor, payload)
     VALUES ($1, $2, 1, 'INTENT_CREATED', NULL, 'DRAFT', $3, $4)`,
    [
      q.tenantId,
      hexToBuf(digest),
      p.actor,
      JSON.stringify({
        provenance: q.provenance,
        possibleDuplicateOf: dup.rows[0] ? bufToHex(dup.rows[0].intent_id) : null,
        supersedes: p.supersedesIntentId ?? null,
      }),
    ],
  );
  const intent = (await getIntent(c, q.tenantId, digest))!;
  await enqueueStatus(c, intent, 1);
  return intent;
}
