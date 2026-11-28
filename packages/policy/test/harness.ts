// Integration harness for M03+: real anvil chain, real PostgreSQL, software passkeys.
import { randomBytes } from "node:crypto";
import { http, type Address, type Hex } from "viem";
import {
  ChainReader,
  deployLocalStack,
  deployPasskeyAccount,
  encodeAssertion,
  faultyTransport,
  LocalBundler,
  mintUsdc,
  SoftwareAuthenticator,
  startAnvil,
  type Anvil,
  type LocalStack,
  type PackedUserOperation,
  type RpcFault,
} from "@passround/chain";
import {
  acceptChannelCommand,
  DOMAINS,
  provisionAdapterAccount,
  provisionTenant,
  registerParty,
  TenantKeys,
  withTenantTx,
  type ChannelCommand,
  type DeploymentConfig,
  type IntentRecord,
  type JournalDeps,
  type KeyMaterial,
} from "@passround/domain";
import { createTestDatabase, type TestDatabase } from "../../../infra/db/testdb.ts";
import {
  acceptInvitation,
  activatePolicy,
  activePolicyDigest,
  BindingWorker,
  invitationHook,
  invitationToken,
  LocalBindingRelay,
  LocalBindingSigner,
  prepareAcceptance,
  registerPasskeyCredential,
  type ApprovalDeps,
  type BindingDeps,
  type PolicyBody,
} from "../src/index.ts";

export const ORIGIN = "https://approve.passround.test";
export const RP_ID = "approve.passround.test";

export function policyBody(over: Partial<PolicyBody["limits"]> = {}, version = 1): PolicyBody {
  return {
    schema: "passround.policy.v1",
    version,
    environment: "local",
    chainId: "31337",
    asset: "USDC",
    allowedModes: ["DIRECT", "CLAIM"],
    limits: {
      perIntentMaxMinor: "500000000",
      dailySenderMaxMinor: "2000000000",
      firstRecipientMaxMinor: "300000000",
      stepUpThresholdMinor: "100000000",
      dualControlThresholdMinor: "400000000",
      environmentExposureCapMinor: "4000000000",
      ...over,
    },
    maxExpirySeconds: 7 * 24 * 3600,
    blockedRecipientCommitments: [],
  };
}

export interface Party {
  alias: string;
  auth: SoftwareAuthenticator;
  account: Address;
}

export interface World {
  anvil: Anvil;
  db: TestDatabase;
  stack: LocalStack;
  material: KeyMaterial;
  tenantId: string;
  telegram: string;
  keys: TenantKeys;
  deployment: DeploymentConfig & { entryPoint: Address; paymaster: Address };
  rpcState: { fault: RpcFault };
  readers: ChainReader[];
  journal: JournalDeps;
  approval: ApprovalDeps;
  binding: BindingDeps;
  relay: LocalBindingRelay;
  worker: BindingWorker;
  bundler: LocalBundler;
  sender: Party;
  stop(): Promise<void>;
}

let seq = 0;

export async function buildWorld(opts: { caps?: Parameters<typeof deployLocalStack>[1]["caps"] } = {}): Promise<World> {
  const anvil = await startAnvil();
  const db = await createTestDatabase();
  const material: KeyMaterial = { kek: randomBytes(32), commitmentKey: randomBytes(32), keyVersion: 1 };
  const { tenantId, tenantCommitment } = await provisionTenant(db.pool, material, "Acme");
  const tg = await provisionAdapterAccount(db.pool, material, tenantId, "TELEGRAM");
  const signer = new LocalBindingSigner(`0x${randomBytes(32).toString("hex")}`);
  const stack = await deployLocalStack(anvil.rpcUrl, {
    tenantCommitment,
    bindingSigner: signer.address,
    caps: opts.caps,
  });
  const deployment = {
    chainId: stack.chainId,
    vault: stack.addresses.vault,
    bindingRegistry: stack.addresses.registry,
    usdc: stack.addresses.usdc,
    asset: { symbol: "DEV", decimals: 8 },
    entryPoint: stack.addresses.entryPoint,
    paymaster: stack.addresses.paymaster,
  };
  const rpcState = { fault: "NONE" as RpcFault };
  const readers = [
    new ChainReader(http(anvil.rpcUrl), stack.addresses, "primary"),
    new ChainReader(faultyTransport(anvil.rpcUrl, rpcState), stack.addresses, "secondary"),
  ];
  await activatePolicy(db.pool, tenantId, policyBody(), {
    id: "admin-1",
    role: "TENANT_ADMIN",
    reason: "initial policy",
    expectedResourceVersion: null,
  });
  const keys = new TenantKeys(material, tenantId);
  const journal: JournalDeps = {
    pool: db.pool,
    keys: material,
    deployment,
    policyDigest: activePolicyDigest,
    onUnlinkedRecipient: invitationHook(),
  };
  const approval: ApprovalDeps = {
    pool: db.pool,
    deployment,
    readers,
    rp: { origin: ORIGIN, rpId: RP_ID },
    environment: "local",
  };
  const binding: BindingDeps = {
    pool: db.pool,
    keys: material,
    deployment,
    tenantCommitment: (t) => new TenantKeys(material, t).commit(DOMAINS.tenant, t),
    readers,
    signer,
  };
  const relay = new LocalBindingRelay(stack);
  const worker = new BindingWorker(binding, relay);
  const senderAuth = new SoftwareAuthenticator(RP_ID, ORIGIN);
  const senderAccount = await deployPasskeyAccount(stack, senderAuth.publicKey);
  await mintUsdc(stack, senderAccount, 10_000_000_000n);
  await registerPasskeyCredential(db.pool, tenantId, {
    ...senderAuth.publicKey,
    smartAccount: senderAccount,
    role: "PARTICIPANT",
    rpId: RP_ID,
  });
  await withTenantTx(db.pool, tenantId, (c) =>
    registerParty(c, keys, "tg:id:1001", { status: "ACTIVE", wallet: senderAccount, reason: "sender smart account" }),
  );
  return {
    anvil,
    db,
    stack,
    material,
    tenantId,
    telegram: tg.adapterAccountId,
    keys,
    deployment,
    rpcState,
    readers,
    journal,
    approval,
    binding,
    relay,
    worker,
    bundler: new LocalBundler(stack),
    sender: { alias: "tg:id:1001", auth: senderAuth, account: senderAccount },
    async stop() {
      await db.drop();
      await anvil.stop();
    },
  };
}

export function inHours(h: number): string {
  return new Date(Date.now() + h * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function pay(
  w: World,
  payload: Record<string, unknown> = {},
  over: Partial<ChannelCommand> = {},
): ChannelCommand {
  seq += 1;
  return {
    tenantId: w.tenantId,
    adapterAccountId: w.telegram,
    channel: "TELEGRAM",
    sourceEventId: `upd-${seq}-${randomBytes(4).toString("hex")}`,
    sourceMessageId: `m-${seq}`,
    conversationRef: "chat-1",
    senderPlatformId: "1001",
    command: "PAY",
    provenance: "EXPLICIT_COMMAND",
    payload: {
      recipientAlias: "tg:@bob",
      amountMinor: "25000000",
      asset: "USDC",
      purpose: "Lunch",
      modePreference: "AUTO",
      expiresAt: inHours(24),
      ...payload,
    },
    ...over,
  };
}

export async function newRecipient(w: World, alias: string): Promise<Party> {
  const auth = new SoftwareAuthenticator(RP_ID, ORIGIN);
  const account = await deployPasskeyAccount(w.stack, auth.publicKey);
  await withTenantTx(w.db.pool, w.tenantId, (c) =>
    registerParty(c, w.keys, alias, { status: "UNLINKED", reason: "invited" }),
  );
  return { alias, auth, account };
}

export function sign(op: PackedUserOperation, auth: SoftwareAuthenticator, hash: Hex): PackedUserOperation {
  return { ...op, signature: encodeAssertion(auth.assert(hash)) };
}

/** Full unlinked-recipient path: request -> invitation -> wallet acceptance -> journal -> CONFIRMED -> CLAIM intent. */
export async function bindViaInvitation(
  w: World,
  recipient: Party,
  payload: Record<string, unknown> = {},
): Promise<{ intent: IntentRecord; invitationId: string; updateId: string }> {
  const r = await acceptChannelCommand(w.journal, pay(w, { recipientAlias: recipient.alias, ...payload }));
  if (r.kind !== "UNLINKED_RECIPIENT") throw new Error(`expected UNLINKED_RECIPIENT, got ${r.kind}`);
  const invitationId = r.detail.invitationId as string;
  const token = invitationToken(w.keys, invitationId);
  const prep = await prepareAcceptance(w.binding, w.tenantId, invitationId, {
    token,
    authenticatedAlias: recipient.alias,
    wallet: recipient.account,
  });
  const acc = await acceptInvitation(w.binding, w.tenantId, invitationId, {
    token,
    authenticatedAlias: recipient.alias,
    wallet: recipient.account,
    recipientSignature: encodeAssertion(recipient.auth.assert(prep.updateDigest)),
  });
  await w.worker.submitNext(w.tenantId);
  const done = await w.worker.reconcile(w.tenantId, acc.updateId);
  if (done.state !== "CONFIRMED") throw new Error(`binding not confirmed: ${done.state}`);
  const intentRow = await withTenantTx(w.db.pool, w.tenantId, (c) =>
    c.query("SELECT intent_id FROM recipient_invitations WHERE tenant_id = $1 AND invitation_id = $2", [
      w.tenantId,
      invitationId,
    ]),
  );
  const { getIntent, bufToHex } = await import("@passround/domain");
  const intent = await withTenantTx(w.db.pool, w.tenantId, (c) =>
    getIntent(c, w.tenantId, bufToHex(intentRow.rows[0].intent_id)),
  );
  return { intent: intent!, invitationId, updateId: acc.updateId };
}
