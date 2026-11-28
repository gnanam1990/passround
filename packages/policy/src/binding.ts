// Recipient invitations and the durable RecipientBindingRegistry update journal (FR-03, FR-04,
// INV-11, INV-12, T-039). An invitation is never economic authority. Acceptance produces one
// jointly signed update (tenant binding signer + new recipient wallet), journaled before relay.
// Submission is fenced and single-shot; timeouts become UNKNOWN; only the exact onchain event,
// agreed by every chain reader, confirms. Confirmation appends the mirrored offchain mapping version
// and only then creates the sender's CLAIM intent that needs a fresh passkey approval.
import { createHash, randomUUID } from "node:crypto";
import { encodeFunctionData, getAddress, hashTypedData, parseEventLogs, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type pg from "pg";
import {
  RecipientBindingRegistryArtifact,
  RelayRejectedError,
  type ChainReader,
  type EoaRelayer,
  type LocalStack,
} from "@passround/chain";
import {
  ALIAS_PREFIXES_RE,
  aliasLookupDigest,
  appendMappingVersion,
  bufToHex,
  deserializePending,
  DomainError,
  getMapping,
  hexToBuf,
  insertCanonicalIntent,
  markReleasableIfBound,
  providerErrorSummary,
  MODES,
  rejectStaleIntent,
  serializePending,
  TenantKeys,
  withTenantTx,
  type DeploymentConfig,
  type KeyMaterial,
  type PendingRequestContext,
  type Tx,
} from "@passround/domain";
import { activePolicyDigest, assertScope } from "./policy.ts";

// ------------------------------------------------------------- signing

/** Tenant binding signer: attests channel authentication only; never signs payments. */
export interface BindingSigner {
  address: Address;
  signDigest(digest: Hex): Promise<Hex>;
}

/** LOCAL development signer. Production keys stay in the approved signing boundary (BINDING_SIGNER_KEY_REF). */
export class LocalBindingSigner implements BindingSigner {
  private readonly account;
  readonly address: Address;
  constructor(privateKey: Hex) {
    this.account = privateKeyToAccount(privateKey);
    this.address = this.account.address;
  }
  signDigest(digest: Hex): Promise<Hex> {
    return this.account.sign({ hash: digest });
  }
}

export interface BindingUpdateMsg {
  tenantCommitment: Hex;
  recipientCommitment: Hex;
  expectedVersion: bigint;
  newVersion: bigint;
  newWallet: Address;
  nonce: Hex;
  expiresAt: bigint;
  chainId: bigint;
  registry: Address;
}

export interface BindingRevocationMsg {
  tenantCommitment: Hex;
  recipientCommitment: Hex;
  expectedVersion: bigint;
  newVersion: bigint;
  nonce: Hex;
  expiresAt: bigint;
  chainId: bigint;
  registry: Address;
}

function domain(chainId: bigint, registry: Address) {
  return { name: "PassroundRecipientBindingRegistry", version: "1", chainId, verifyingContract: registry } as const;
}

export function hashBindingUpdate(u: BindingUpdateMsg): Hex {
  return hashTypedData({
    domain: domain(u.chainId, u.registry),
    types: {
      BindingUpdate: [
        { name: "tenantCommitment", type: "bytes32" },
        { name: "recipientCommitment", type: "bytes32" },
        { name: "expectedVersion", type: "uint64" },
        { name: "newVersion", type: "uint64" },
        { name: "newWallet", type: "address" },
        { name: "nonce", type: "bytes32" },
        { name: "expiresAt", type: "uint64" },
        { name: "chainId", type: "uint256" },
        { name: "registry", type: "address" },
      ],
    },
    primaryType: "BindingUpdate",
    message: u,
  });
}

export function hashBindingRevocation(r: BindingRevocationMsg): Hex {
  return hashTypedData({
    domain: domain(r.chainId, r.registry),
    types: {
      BindingRevocation: [
        { name: "tenantCommitment", type: "bytes32" },
        { name: "recipientCommitment", type: "bytes32" },
        { name: "expectedVersion", type: "uint64" },
        { name: "newVersion", type: "uint64" },
        { name: "nonce", type: "bytes32" },
        { name: "expiresAt", type: "uint64" },
        { name: "chainId", type: "uint256" },
        { name: "registry", type: "address" },
      ],
    },
    primaryType: "BindingRevocation",
    message: r,
  });
}

// --------------------------------------------------------------- relay

export type BindingFault = "NONE" | "DROP_RESPONSE_AFTER_BROADCAST" | "REJECT_BEFORE_BROADCAST";

/** Relays a signed registry update. Fault modes exist for deterministic local fault injection. */
export interface BindingRelay {
  submit(
    kind: "BIND" | "REVOKE",
    msg: BindingUpdateMsg | BindingRevocationMsg,
    authority: Hex,
    recipient: Hex | null,
  ): Promise<Hex>;
}

export class LocalBindingRelay implements BindingRelay {
  fault: BindingFault = "NONE";
  constructor(readonly stack: LocalStack) {}
  async submit(
    kind: "BIND" | "REVOKE",
    msg: BindingUpdateMsg | BindingRevocationMsg,
    authority: Hex,
    recipient: Hex | null,
  ) {
    if (this.fault === "REJECT_BEFORE_BROADCAST") throw new RelayRejectedError("relay rejected before broadcast");
    const tx =
      kind === "BIND"
        ? await this.stack.relayer.writeContract({
            address: this.stack.addresses.registry,
            abi: RecipientBindingRegistryArtifact.abi,
            functionName: "registerOrRotate",
            args: [msg as BindingUpdateMsg, authority, recipient!],
            gas: 2_000_000n,
          })
        : await this.stack.relayer.writeContract({
            address: this.stack.addresses.registry,
            abi: RecipientBindingRegistryArtifact.abi,
            functionName: "revokeBinding",
            args: [msg as BindingRevocationMsg, authority],
            gas: 2_000_000n,
          });
    if (this.fault === "DROP_RESPONSE_AFTER_BROADCAST")
      throw new Error("relay response lost after broadcast (injected)");
    return tx;
  }
}

/** Production registry relay through the relayer EOA (definite vs ambiguous outcomes as EoaRelayer). */
export class EoaBindingRelay implements BindingRelay {
  constructor(
    readonly relayer: Pick<EoaRelayer, "send">,
    readonly registry: Address,
  ) {}
  submit(kind: "BIND" | "REVOKE", msg: BindingUpdateMsg | BindingRevocationMsg, authority: Hex, recipient: Hex | null) {
    const data =
      kind === "BIND"
        ? encodeFunctionData({
            abi: RecipientBindingRegistryArtifact.abi,
            functionName: "registerOrRotate",
            args: [msg as BindingUpdateMsg, authority, recipient!],
          })
        : encodeFunctionData({
            abi: RecipientBindingRegistryArtifact.abi,
            functionName: "revokeBinding",
            args: [msg as BindingRevocationMsg, authority],
          });
    return this.relayer.send({
      to: this.registry,
      data,
      label: kind === "BIND" ? "registerOrRotate" : "revokeBinding",
    });
  }
}

// ---------------------------------------------------------- invitations

export interface BindingDeps {
  pool: pg.Pool;
  keys: KeyMaterial;
  deployment: DeploymentConfig;
  tenantCommitment: (tenantId: string) => Hex;
  readers: ChainReader[];
  signer: BindingSigner;
  now?: () => Date;
}

const INVITATION_TTL_SECONDS = 48 * 3600;

export function invitationToken(keys: TenantKeys, invitationId: string): string {
  return keys.commit("Passround.InvitationToken.v1", invitationId).slice(2);
}

function tokenDigest(token: string): Buffer {
  return createHash("sha256").update(`Passround.InvitationTokenDigest.v1|${token}`).digest();
}

/** JournalDeps.onUnlinkedRecipient implementation: creates one unfunded invitation per source event. */
export function invitationHook(now: () => Date = () => new Date()) {
  return async (c: Tx, keys: TenantKeys, ctx: { pending: PendingRequestContext; mappingId: string }) => {
    const invitationId = randomUUID();
    const expires = new Date(
      Math.min(now().getTime() + INVITATION_TTL_SECONDS * 1000, Number(ctx.pending.expiresAtUnix) * 1000),
    );
    await c.query(
      `INSERT INTO recipient_invitations (tenant_id, invitation_id, mapping_id, token_digest, adapter_account_id,
         source_event_id_hash, pending_request, delivery_target_id, expires_at, state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'OPEN')`,
      [
        keys.tenantId,
        invitationId,
        ctx.mappingId,
        tokenDigest(invitationToken(keys, invitationId)),
        ctx.pending.adapterAccountId,
        hexToBuf(ctx.pending.sourceEventIdHash),
        JSON.stringify(serializePending(ctx.pending)),
        ctx.pending.deliveryTargetId?.toString() ?? null,
        expires,
      ],
    );
    return { invitationId };
  };
}

interface InvitationRow {
  invitation_id: string;
  mapping_id: string;
  token_digest: Buffer;
  pending_request: Record<string, string | null>;
  expires_at: Date;
  state: string;
  binding_update_id: string | null;
  intent_id: Buffer | null;
}

async function loadInvitation(c: Tx, tenantId: string, invitationId: string, lock: boolean): Promise<InvitationRow> {
  const r = await c.query<InvitationRow>(
    `SELECT invitation_id, mapping_id, token_digest, pending_request, expires_at, state, binding_update_id, intent_id
     FROM recipient_invitations WHERE tenant_id = $1 AND invitation_id = $2${lock ? " FOR UPDATE" : ""}`,
    [tenantId, invitationId],
  );
  if (!r.rows[0]) throw new DomainError("NOT_FOUND", "invitation not found");
  return r.rows[0];
}

export interface AcceptanceInput {
  token: string;
  /** Platform-scoped alias proven by the channel's own authentication (e.g. verified Telegram initData). */
  authenticatedAlias: string;
  /**
   * Stable channel account key proven by the same authentication (e.g. "TELEGRAM:<numeric user id>").
   * The first acceptance pins the mapping to it; later acceptances for the mapping must present the same
   * account, so a released and re-registered username cannot take over the recipient.
   */
  authenticatedPlatformKey?: string;
  wallet: Address;
}

async function buildAcceptanceUpdate(
  c: Tx,
  deps: BindingDeps,
  tenantId: string,
  inv: InvitationRow,
  input: AcceptanceInput,
) {
  const keys = new TenantKeys(deps.keys, tenantId);
  const now = deps.now?.() ?? new Date();
  if (!tokenDigest(input.token).equals(inv.token_digest))
    throw new DomainError("MAPPING_UNVERIFIED", "invitation token mismatch");
  if (inv.expires_at.getTime() <= now.getTime()) throw new DomainError("MAPPING_UNVERIFIED", "invitation expired");
  const rc = await c.query<{
    alias_lookup_digest: Buffer;
    recipient_commitment: Buffer;
    bound_platform_digest: Buffer | null;
  }>(
    "SELECT alias_lookup_digest, recipient_commitment, bound_platform_digest FROM recipients WHERE tenant_id = $1 AND mapping_id = $2",
    [tenantId, inv.mapping_id],
  );
  const row = rc.rows[0]!;
  // The intended recipient must prove the invited channel identity; a forwarded link proves nothing.
  if (!row.alias_lookup_digest.equals(hexToBuf(aliasLookupDigest(keys, input.authenticatedAlias)))) {
    throw new DomainError("MAPPING_UNVERIFIED", "authenticated channel identity is not the invited recipient");
  }
  const platformDigest = input.authenticatedPlatformKey
    ? hexToBuf(keys.commit("Passround.BoundPlatform.v1", input.authenticatedPlatformKey))
    : null;
  if (row.bound_platform_digest && !(platformDigest && platformDigest.equals(row.bound_platform_digest))) {
    throw new DomainError(
      "MAPPING_UNVERIFIED",
      "this handle was bound by a different channel account; the invited handle may have changed owner",
    );
  }
  const raw = new RegExp(`^(?:${ALIAS_PREFIXES_RE}):evm:(0x[0-9a-f]{40})$`).exec(input.authenticatedAlias);
  if (raw && getAddress(input.wallet).toLowerCase() !== raw[1]) {
    throw new DomainError("MAPPING_UNVERIFIED", "a raw address can only be bound to itself");
  }
  const recipientCommitment = bufToHex(row.recipient_commitment);
  const onchain = await deps.readers[0]!.binding(recipientCommitment);
  const mapping = (await getMapping(c, tenantId, inv.mapping_id))!;
  if (mapping.version !== onchain.version) {
    throw new DomainError("AMBIGUOUS_EXTERNAL_STATE", "offchain mapping is not yet reconciled with the registry");
  }
  const msg: BindingUpdateMsg = {
    tenantCommitment: deps.tenantCommitment(tenantId),
    recipientCommitment,
    expectedVersion: onchain.version,
    newVersion: onchain.version + 1n,
    newWallet: getAddress(input.wallet),
    nonce: keys.commit("Passround.BindingNonce.v1", inv.invitation_id, onchain.version.toString()),
    expiresAt: BigInt(Math.floor(inv.expires_at.getTime() / 1000)),
    chainId: deps.deployment.chainId,
    registry: deps.deployment.bindingRegistry,
  };
  return { msg, digest: hashBindingUpdate(msg), mapping, platformDigest, pinned: !!row.bound_platform_digest };
}

/** Returns the exact update the recipient wallet must sign (EIP-712, ERC-1271 compatible). */
export async function prepareAcceptance(
  deps: BindingDeps,
  tenantId: string,
  invitationId: string,
  input: AcceptanceInput,
) {
  return withTenantTx(deps.pool, tenantId, async (c) => {
    const inv = await loadInvitation(c, tenantId, invitationId, false);
    if (inv.state !== "OPEN") throw new DomainError("DUPLICATE_EVENT", `invitation is ${inv.state}`);
    const { msg, digest } = await buildAcceptanceUpdate(c, deps, tenantId, inv, input);
    return { update: msg, updateDigest: digest };
  });
}

export interface BindingUpdateView {
  updateId: string;
  /** Internal: used by callers to check the reader is the bound recipient; never returned to clients. */
  recipientCommitment: Hex;
  kind: "BIND" | "REVOKE";
  updateDigest: Hex;
  expectedVersion: bigint;
  newVersion: bigint;
  state: string;
  txHash: Hex | null;
  walletFingerprint: string | null;
}

function view(r: Record<string, unknown>): BindingUpdateView {
  const w = r.new_wallet as Buffer | null;
  const wallet = w ? getAddress(bufToHex(w)) : null;
  return {
    updateId: r.update_id as string,
    recipientCommitment: bufToHex(r.recipient_commitment as Buffer),
    kind: r.kind as "BIND" | "REVOKE",
    updateDigest: bufToHex(r.update_digest as Buffer),
    expectedVersion: BigInt(r.expected_version as string),
    newVersion: BigInt(r.new_version as string),
    state: r.state as string,
    txHash: r.tx_hash ? bufToHex(r.tx_hash as Buffer) : null,
    walletFingerprint: wallet ? `${wallet.slice(0, 6)}…${wallet.slice(-4)}` : null,
  };
}

async function appendBindingEvent(
  c: Tx,
  tenantId: string,
  updateId: string,
  from: string | null,
  to: string,
  evidence: object,
) {
  await c.query(
    `INSERT INTO binding_update_events (tenant_id, update_id, seq, from_state, to_state, evidence)
     VALUES ($1, $2, (SELECT coalesce(max(seq), 0) + 1 FROM binding_update_events WHERE tenant_id = $1 AND update_id = $2), $3, $4, $5)`,
    [tenantId, updateId, from, to, JSON.stringify(evidence)],
  );
}

/**
 * Accepts an invitation. Verifies the authenticated channel identity, single-use token and expiry,
 * verifies the recipient wallet's signature (EOA or ERC-1271) over the exact update, obtains the
 * tenant binding signer's attestation and persists both before any relay. Duplicate acceptance
 * returns the existing update.
 */
export async function acceptInvitation(
  deps: BindingDeps,
  tenantId: string,
  invitationId: string,
  input: AcceptanceInput & { recipientSignature: Hex },
): Promise<BindingUpdateView & { duplicate: boolean }> {
  return withTenantTx(deps.pool, tenantId, async (c) => {
    const inv = await loadInvitation(c, tenantId, invitationId, true);
    if (inv.state !== "OPEN") {
      if (!inv.binding_update_id) throw new DomainError("DUPLICATE_EVENT", `invitation is ${inv.state}`);
      if (!tokenDigest(input.token).equals(inv.token_digest))
        throw new DomainError("MAPPING_UNVERIFIED", "invitation token mismatch");
      const existing = await c.query("SELECT * FROM binding_updates WHERE tenant_id = $1 AND update_id = $2", [
        tenantId,
        inv.binding_update_id,
      ]);
      return { ...view(existing.rows[0]), duplicate: true };
    }
    const { msg, digest, mapping, platformDigest, pinned } = await buildAcceptanceUpdate(c, deps, tenantId, inv, input);
    const valid = await deps.readers[0]!.isValidSignature(msg.newWallet, digest, input.recipientSignature);
    if (!valid) throw new DomainError("MAPPING_UNVERIFIED", "recipient wallet signature is not valid for this update");
    const authority = await deps.signer.signDigest(digest);
    const updateId = randomUUID();
    const r = await c.query(
      `INSERT INTO binding_updates (tenant_id, update_id, kind, mapping_id, recipient_commitment, expected_version, new_version,
         new_wallet, nonce, update_expires_at, update_digest, authority_signature, recipient_signature, state, invitation_id, reason)
       VALUES ($1,$2,'BIND',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'READY',$13,'invitation accepted') RETURNING *`,
      [
        tenantId,
        updateId,
        mapping.mappingId,
        hexToBuf(msg.recipientCommitment),
        msg.expectedVersion.toString(),
        msg.newVersion.toString(),
        hexToBuf(msg.newWallet),
        hexToBuf(msg.nonce),
        msg.expiresAt.toString(),
        hexToBuf(digest),
        hexToBuf(authority),
        hexToBuf(input.recipientSignature),
        invitationId,
      ],
    );
    await appendBindingEvent(c, tenantId, updateId, null, "READY", { invitationId, walletProof: "VERIFIED" });
    if (platformDigest && !pinned) {
      await c.query(
        "UPDATE recipients SET bound_platform_digest = $3 WHERE tenant_id = $1 AND mapping_id = $2 AND bound_platform_digest IS NULL",
        [tenantId, mapping.mappingId, platformDigest],
      );
    }
    await c.query(
      "UPDATE recipient_invitations SET state = 'ACCEPTED', binding_update_id = $3, updated_at = now() WHERE tenant_id = $1 AND invitation_id = $2",
      [tenantId, invitationId, updateId],
    );
    return { ...view(r.rows[0]), duplicate: false };
  });
}

/** Signer-attested revocation at the next version; selects no replacement and never touches funded intents. */
export async function requestRevocation(
  deps: BindingDeps,
  tenantId: string,
  mappingId: string,
  actor: { id: string; role: string; reason: string },
): Promise<BindingUpdateView> {
  assertScope(actor.role, "binding:revoke");
  if (!actor.reason.trim()) throw new DomainError("INVALID_REQUEST", "a reason is required");
  const keys = new TenantKeys(deps.keys, tenantId);
  return withTenantTx(deps.pool, tenantId, async (c) => {
    const mapping = await getMapping(c, tenantId, mappingId);
    if (!mapping || mapping.status !== "ACTIVE") throw new DomainError("MAPPING_UNVERIFIED", "binding is not active");
    const onchain = await deps.readers[0]!.binding(mapping.recipientCommitment);
    if (!onchain.active || onchain.version !== mapping.version) {
      throw new DomainError("AMBIGUOUS_EXTERNAL_STATE", "offchain mapping is not reconciled with the registry");
    }
    const now = deps.now?.() ?? new Date();
    const msg: BindingRevocationMsg = {
      tenantCommitment: deps.tenantCommitment(tenantId),
      recipientCommitment: mapping.recipientCommitment,
      expectedVersion: onchain.version,
      newVersion: onchain.version + 1n,
      nonce: keys.commit("Passround.RevocationNonce.v1", mappingId, onchain.version.toString()),
      expiresAt: BigInt(Math.floor(now.getTime() / 1000) + 3600),
      chainId: deps.deployment.chainId,
      registry: deps.deployment.bindingRegistry,
    };
    const digest = hashBindingRevocation(msg);
    const authority = await deps.signer.signDigest(digest);
    const updateId = randomUUID();
    const r = await c.query(
      `INSERT INTO binding_updates (tenant_id, update_id, kind, mapping_id, recipient_commitment, expected_version, new_version,
         nonce, update_expires_at, update_digest, authority_signature, state, reason)
       VALUES ($1,$2,'REVOKE',$3,$4,$5,$6,$7,$8,$9,$10,'READY',$11) RETURNING *`,
      [
        tenantId,
        updateId,
        mappingId,
        hexToBuf(msg.recipientCommitment),
        msg.expectedVersion.toString(),
        msg.newVersion.toString(),
        hexToBuf(msg.nonce),
        msg.expiresAt.toString(),
        hexToBuf(digest),
        hexToBuf(authority),
        `${actor.role}:${actor.id}: ${actor.reason}`,
      ],
    );
    await appendBindingEvent(c, tenantId, updateId, null, "READY", { kind: "REVOKE", actorRole: actor.role });
    return view(r.rows[0]);
  });
}

export async function getBindingUpdate(
  pool: pg.Pool,
  tenantId: string,
  updateId: string,
): Promise<BindingUpdateView | null> {
  return withTenantTx(pool, tenantId, async (c) => {
    const r = await c.query("SELECT * FROM binding_updates WHERE tenant_id = $1 AND update_id = $2", [
      tenantId,
      updateId,
    ]);
    return r.rows[0] ? view(r.rows[0]) : null;
  });
}

// --------------------------------------------------------------- worker

interface UpdateRow {
  update_id: string;
  kind: "BIND" | "REVOKE";
  mapping_id: string;
  recipient_commitment: Buffer;
  expected_version: string;
  new_version: string;
  new_wallet: Buffer | null;
  nonce: Buffer;
  update_expires_at: string;
  update_digest: Buffer;
  authority_signature: Buffer;
  recipient_signature: Buffer | null;
  state: string;
  fencing_token: string;
  tx_hash: Buffer | null;
  invitation_id: string | null;
}

function msgOf(row: UpdateRow, deps: BindingDeps, tenantId: string): BindingUpdateMsg | BindingRevocationMsg {
  const base = {
    tenantCommitment: deps.tenantCommitment(tenantId),
    recipientCommitment: bufToHex(row.recipient_commitment),
    expectedVersion: BigInt(row.expected_version),
    newVersion: BigInt(row.new_version),
    nonce: bufToHex(row.nonce),
    expiresAt: BigInt(row.update_expires_at),
    chainId: deps.deployment.chainId,
    registry: deps.deployment.bindingRegistry,
  };
  return row.kind === "BIND" ? { ...base, newWallet: getAddress(bufToHex(row.new_wallet!)) } : base;
}

export type Observation = {
  reader: string;
  used: boolean | null;
  receiptStatus: "success" | "reverted" | "absent" | "error";
  eventMatched: boolean;
};

export class BindingWorker {
  constructor(
    readonly deps: BindingDeps,
    readonly relay: BindingRelay,
    readonly workerId: string = `binding-worker-${randomUUID().slice(0, 8)}`,
    readonly leaseSeconds = 30,
  ) {}

  /** Claims one READY update, journals SUBMITTING with a fresh fencing token, then relays once. */
  async submitNext(tenantId: string): Promise<BindingUpdateView | null> {
    // Recorded with the claim so recovery searches the registry events from here, never from block 0.
    const fromBlock = await this.deps.readers[0]!.client.getBlockNumber();
    const claimed = await withTenantTx(this.deps.pool, tenantId, async (c) => {
      const r = await c.query<UpdateRow>(
        `UPDATE binding_updates SET state = 'SUBMITTING', fencing_token = fencing_token + 1, lease_owner = $2,
           lease_expires_at = now() + make_interval(secs => $3), submissions = submissions + 1
         WHERE tenant_id = $1 AND update_id = (
           SELECT update_id FROM binding_updates WHERE tenant_id = $1 AND state = 'READY' ORDER BY created_at
           FOR UPDATE SKIP LOCKED LIMIT 1)
         RETURNING *`,
        [tenantId, this.workerId, this.leaseSeconds],
      );
      const row = r.rows[0];
      if (row)
        await appendBindingEvent(c, tenantId, row.update_id, "READY", "SUBMITTING", {
          worker: this.workerId,
          fence: row.fencing_token,
          fromBlock: fromBlock.toString(),
        });
      return row ?? null;
    });
    if (!claimed) return null;
    const fence = claimed.fencing_token;
    let txHash: Hex | null = null;
    let outcome: "SUBMITTED" | "UNKNOWN" | "REVERTED" = "SUBMITTED";
    let evidence: Record<string, unknown> = {};
    try {
      txHash = await this.relay.submit(
        claimed.kind,
        msgOf(claimed, this.deps, tenantId),
        bufToHex(claimed.authority_signature),
        claimed.recipient_signature ? bufToHex(claimed.recipient_signature) : null,
      );
    } catch (e) {
      if (e instanceof RelayRejectedError) {
        outcome = "REVERTED";
        evidence = { definite: "NOT_BROADCAST", error: providerErrorSummary(e) };
      } else {
        outcome = "UNKNOWN";
        txHash = (e as { txHash?: Hex | null }).txHash ?? null; // computed before sending, when known
        evidence = { ambiguous: providerErrorSummary(e) };
      }
    }
    await withTenantTx(this.deps.pool, tenantId, async (c) => {
      // Fencing: only the lease holder that journaled SUBMITTING may record the relay outcome.
      const u = await c.query(
        `UPDATE binding_updates SET state = $3, tx_hash = COALESCE($4, tx_hash), lease_owner = NULL, lease_expires_at = NULL
         WHERE tenant_id = $1 AND update_id = $2 AND fencing_token = $5 AND state = 'SUBMITTING'`,
        [tenantId, claimed.update_id, outcome, txHash ? hexToBuf(txHash) : null, fence],
      );
      if (u.rowCount === 1)
        await appendBindingEvent(c, tenantId, claimed.update_id, "SUBMITTING", outcome, { txHash, ...evidence });
    });
    return getBindingUpdate(this.deps.pool, tenantId, claimed.update_id);
  }

  /** A worker that died while SUBMITTING may or may not have broadcast: the update becomes UNKNOWN. */
  async recoverExpiredLeases(tenantId: string): Promise<number> {
    return withTenantTx(this.deps.pool, tenantId, async (c) => {
      const r = await c.query<{ update_id: string }>(
        `UPDATE binding_updates SET state = 'UNKNOWN', lease_owner = NULL, lease_expires_at = NULL
         WHERE tenant_id = $1 AND state = 'SUBMITTING' AND lease_expires_at < now() RETURNING update_id`,
        [tenantId],
      );
      for (const row of r.rows)
        await appendBindingEvent(c, tenantId, row.update_id, "SUBMITTING", "UNKNOWN", { reason: "LEASE_EXPIRED" });
      return r.rowCount ?? 0;
    });
  }

  async observe(row: UpdateRow, fromBlock = 0n): Promise<Observation[]> {
    const digest = bufToHex(row.update_digest);
    return Promise.all(
      this.deps.readers.map(async (reader): Promise<Observation> => {
        let used: boolean | null;
        let receiptStatus: Observation["receiptStatus"] = "absent";
        let eventMatched = false;
        try {
          used = await reader.usedBindingUpdate(digest);
        } catch {
          used = null;
        }
        if (row.tx_hash) {
          try {
            const rc = await reader.client.getTransactionReceipt({ hash: bufToHex(row.tx_hash) });
            receiptStatus = rc.status;
            const logs = parseEventLogs({ abi: RecipientBindingRegistryArtifact.abi, logs: rc.logs, strict: false });
            eventMatched = logs.some((l) => {
              const a = l.args as Record<string, unknown>;
              if (l.address.toLowerCase() !== this.deps.deployment.bindingRegistry.toLowerCase()) return false;
              if (row.kind === "BIND") {
                return (
                  l.eventName === "BindingUpdated" &&
                  a.updateDigest === digest &&
                  a.newVersion === BigInt(row.new_version) &&
                  getAddress(a.newWallet as Address) === getAddress(bufToHex(row.new_wallet!))
                );
              }
              return (
                l.eventName === "BindingRevoked" &&
                a.revocationDigest === digest &&
                a.newVersion === BigInt(row.new_version)
              );
            });
          } catch (e) {
            receiptStatus = /could not be found|not found/i.test((e as Error).message) ? "absent" : "error";
          }
        }
        if (!eventMatched && used) {
          try {
            const evName = row.kind === "BIND" ? "BindingUpdated" : "BindingRevoked";
            const logs = await reader.scanEvents({
              address: this.deps.deployment.bindingRegistry,
              abi: RecipientBindingRegistryArtifact.abi,
              eventName: evName,
              args: row.kind === "BIND" ? { updateDigest: digest } : { revocationDigest: digest },
              fromBlock,
            });
            eventMatched = logs.length > 0;
          } catch {
            /* observation unavailable */
          }
        }
        return { reader: reader.label, used, receiptStatus, eventMatched };
      }),
    );
  }

  /** Reconciles one update from authoritative chain evidence; never resubmits. */
  async reconcile(tenantId: string, updateId: string): Promise<BindingUpdateView> {
    const row = await withTenantTx(this.deps.pool, tenantId, async (c) => {
      const r = await c.query<UpdateRow>("SELECT * FROM binding_updates WHERE tenant_id = $1 AND update_id = $2", [
        tenantId,
        updateId,
      ]);
      return r.rows[0]!;
    });
    if (["CONFIRMED", "REVERTED", "EXPIRED", "READY", "SUBMITTING"].includes(row.state)) {
      return (await getBindingUpdate(this.deps.pool, tenantId, updateId))!;
    }
    const submitted = await withTenantTx(this.deps.pool, tenantId, (c) =>
      c.query<{ from_block: string | null }>(
        `SELECT evidence->>'fromBlock' AS from_block FROM binding_update_events
         WHERE tenant_id = $1 AND update_id = $2 AND to_state = 'SUBMITTING' ORDER BY seq LIMIT 1`,
        [tenantId, updateId],
      ),
    );
    const obs = await this.observe(row, BigInt(submitted.rows[0]?.from_block ?? "0"));
    // Confirmation requires every independent reader to show the digest used AND the exact event.
    const allConfirmed = obs.every((o) => o.used === true && o.eventMatched);
    const allReverted = obs.every((o) => o.used === false && o.receiptStatus === "reverted");
    const disagreement =
      new Set(obs.map((o) => `${o.used}|${o.receiptStatus}`)).size > 1 || obs.some((o) => o.used === null);
    let next: string | null = null;
    if (allConfirmed) next = "CONFIRMED";
    else if (allReverted) next = "REVERTED";
    else if (!disagreement && obs.every((o) => o.used === false && o.receiptStatus === "absent")) {
      const chainNow = await this.deps.readers[0]!.blockTimestamp();
      if (chainNow > BigInt(row.update_expires_at)) next = "EXPIRED"; // can never execute: definite non-occurrence
    }
    if (!next && row.state === "SUBMITTED" && disagreement) next = "UNKNOWN";
    if (!next) {
      await withTenantTx(this.deps.pool, tenantId, (c) =>
        appendBindingEvent(c, tenantId, updateId, row.state, row.state, {
          observation: obs,
          note: "NO_AUTHORITATIVE_OUTCOME",
        }),
      );
      return (await getBindingUpdate(this.deps.pool, tenantId, updateId))!;
    }
    await withTenantTx(this.deps.pool, tenantId, async (c) => {
      const u = await c.query(
        "UPDATE binding_updates SET state = $3 WHERE tenant_id = $1 AND update_id = $2 AND state = $4",
        [tenantId, updateId, next, row.state],
      );
      if (u.rowCount !== 1) return;
      await appendBindingEvent(c, tenantId, updateId, row.state, next!, { observation: obs });
      if (next === "CONFIRMED") await this.applyConfirmed(c, tenantId, row);
      if ((next === "REVERTED" || next === "EXPIRED") && row.invitation_id) {
        // The invitation stays unusable; a new acceptance needs a new update (fresh signatures).
        await c.query(
          "UPDATE recipient_invitations SET state = 'EXPIRED', updated_at = now() WHERE tenant_id = $1 AND invitation_id = $2 AND state = 'ACCEPTED'",
          [tenantId, row.invitation_id],
        );
      }
    });
    return (await getBindingUpdate(this.deps.pool, tenantId, updateId))!;
  }

  /** Mirrors the confirmed registry version offchain and creates the CLAIM intent for a bound invitation. */
  private async applyConfirmed(c: Tx, tenantId: string, row: UpdateRow): Promise<void> {
    const keys = new TenantKeys(this.deps.keys, tenantId);
    const change = await appendMappingVersion(
      c,
      keys,
      row.mapping_id,
      {
        status: row.kind === "BIND" ? "ACTIVE" : "REVOKED",
        wallet: row.kind === "BIND" ? getAddress(bufToHex(row.new_wallet!)) : null,
        reason: `registry ${row.kind} confirmed (${bufToHex(row.update_digest)})`,
        expectedVersion: BigInt(row.expected_version),
      },
      (tx, id, reason) => rejectStaleIntent(tx, tenantId, id, reason),
    );
    if (change.mapping.version !== BigInt(row.new_version)) {
      throw new DomainError("CHAIN_EVIDENCE_MISMATCH", "offchain mapping version diverged from registry");
    }
    if (row.kind !== "BIND" || !row.invitation_id) return;
    const inv = await loadInvitation(c, tenantId, row.invitation_id, true);
    if (inv.state !== "ACCEPTED") return;
    const pending = deserializePending(inv.pending_request);
    if (inv.intent_id) {
      // DR-0003 reservation: no new intent. The reservation becomes RELEASABLE (once funded) and the sender
      // is asked to confirm this wallet; a wallet equal to the sender's is never releasable.
      const selfPayment =
        !!change.mapping.wallet && getAddress(change.mapping.wallet) === getAddress(pending.senderWallet);
      await c.query(
        "UPDATE recipient_invitations SET state = $3, updated_at = now() WHERE tenant_id = $1 AND invitation_id = $2",
        [tenantId, row.invitation_id, selfPayment ? "DECLINED" : "BOUND"],
      );
      if (selfPayment) {
        await appendBindingEvent(c, tenantId, row.update_id, "CONFIRMED", "CONFIRMED", {
          invitation: "DECLINED",
          reason: "SELF_PAYMENT",
        });
        return;
      }
      await markReleasableIfBound(c, tenantId, bufToHex(inv.intent_id), "system:binding-confirmed");
      return;
    }
    // F-23: the deferred CLAIM intent must satisfy the same request checks as the direct path at the moment
    // it is created: the sender is still bound to the wallet it requested from (SENDER_UNBOUND), and the
    // newly bound recipient wallet is not the sender's own wallet (SELF_PAYMENT).
    const senderMapping = pending.senderMappingId ? await getMapping(c, tenantId, pending.senderMappingId) : null;
    const senderStillBound =
      !!senderMapping &&
      senderMapping.status === "ACTIVE" &&
      !!senderMapping.wallet &&
      getAddress(senderMapping.wallet) === getAddress(pending.senderWallet);
    const selfPayment =
      !!change.mapping.wallet && getAddress(change.mapping.wallet) === getAddress(pending.senderWallet);
    if (!senderStillBound || selfPayment) {
      await c.query(
        "UPDATE recipient_invitations SET state = 'DECLINED', updated_at = now() WHERE tenant_id = $1 AND invitation_id = $2",
        [tenantId, row.invitation_id],
      );
      await appendBindingEvent(c, tenantId, row.update_id, "CONFIRMED", "CONFIRMED", {
        invitation: "DECLINED",
        reason: selfPayment ? "SELF_PAYMENT" : "SENDER_UNBOUND",
      });
      return;
    }
    const intent = await insertCanonicalIntent(
      c,
      keys,
      { deployment: this.deps.deployment, policyDigest: activePolicyDigest },
      {
        pending,
        recipient: change.mapping,
        mode: MODES.CLAIM,
        nonceRevision: `invitation:${row.invitation_id}`,
        actor: "system:binding-confirmed",
      },
    );
    await c.query(
      "UPDATE recipient_invitations SET state = 'INTENT_CREATED', intent_id = $3, updated_at = now() WHERE tenant_id = $1 AND invitation_id = $2",
      [tenantId, row.invitation_id, hexToBuf(intent.intentId)],
    );
  }
}
