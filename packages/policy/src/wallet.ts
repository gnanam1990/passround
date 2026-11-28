// Passkey wallet onboarding (testnet path). A channel-authenticated user creates a passkey; Passround
// deploys the passkey smart account for exactly that key (CREATE2 address derived only from the key)
// and binds the user's own sender identity to it. Passround never holds the key: the account accepts
// only that passkey's signatures, and whoever pays for deployment gains no authority over it.
//
// This stands in for Circle Modular Wallet on testnet (DR-0002); the Circle integration stays NOT_RUN.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { encodeFunctionData, getAddress, type Address, type Hex } from "viem";
import type pg from "pg";
import {
  PasskeyAccountFactoryArtifact,
  SponsorPaymasterArtifact,
  verifyRegistration,
  type ChainReader,
  type EoaRelayer,
  type RegistrationInput,
  type RelyingParty,
} from "@passround/chain";
import {
  aliasChannel,
  appendMappingVersion,
  consumeChallengeOnce,
  DomainError,
  hexToBuf,
  registerParty,
  resolveAlias,
  TenantKeys,
  withTenantTx,
  type KeyMaterial,
  type Tx,
} from "@passround/domain";

import { recordWalletIdentity } from "./wallet-links.ts";

const CHALLENGE_TTL_SECONDS = 300;

/** Deploys (and, with sponsorship, allowlists) the passkey account for a key. */
export interface AccountProvisioner {
  accountAddress(qx: Hex, qy: Hex): Promise<Address>;
  /** Idempotent; resolves once the account exists onchain. */
  provision(qx: Hex, qy: Hex): Promise<Address>;
}

export interface WalletDeps {
  pool: pg.Pool;
  keys: KeyMaterial;
  /** New passkeys are made only for rp.rpId; rp.legacy (DR-0041) only checks passkeys made on the old host. */
  rp: RelyingParty;
  reader: ChainReader;
  provisioner: AccountProvisioner;
  now?: () => number;
}

export interface WalletChallenge {
  /** Opaque, MAC-protected and single use; returned with the registration. */
  token: string;
  /** 32-byte WebAuthn challenge derived from the token. */
  challenge: Hex;
  /** Stable, nonidentifying WebAuthn user handle for this channel account (base64url). */
  userHandle: string;
}

function mac(keys: TenantKeys, platformKey: string, ts: string, nonce: string): string {
  return keys.commit("Passround.WalletChallenge.v1", platformKey, ts, nonce).slice(2);
}

/**
 * DR-0021: every wallet step (setup, link, unlink, username claim) consumes its token in this one scope, so a
 * token and the passkey response over its challenge are accepted once in total, never once per step.
 */
export const WALLET_TOKEN_SCOPE = "wallet-token";

/** Wallet setups in progress in this process, by tenant and chat identity (DR-0021). */
const settingUp = new Set<string>();

/** The WebAuthn challenge a wallet token stands for (registration, and DR-0012 link/unlink/username proofs). */
export function walletChallengeOf(token: string): Hex {
  return challengeOf(token);
}

function challengeOf(token: string): Hex {
  return `0x${createHash("sha256").update(`Passround.WalletRegistration.v1|${token}`, "utf8").digest("hex")}`;
}

export function walletChallenge(material: KeyMaterial, tenantId: string, platformKey: string, nowMs = Date.now()) {
  const keys = new TenantKeys(material, tenantId);
  const ts = String(Math.floor(nowMs / 1000));
  const nonce = randomBytes(16).toString("hex");
  const token = `${ts}.${nonce}.${mac(keys, platformKey, ts, nonce)}`;
  const handle = Buffer.from(keys.commit("Passround.WalletUserHandle.v1", platformKey).slice(2, 34), "hex");
  return { token, challenge: challengeOf(token), userHandle: handle.toString("base64url") } satisfies WalletChallenge;
}

/** True when the token was issued for this chat account by walletChallenge and has not expired. */
export function checkWalletToken(keys: TenantKeys, platformKey: string, token: string, nowMs: number): boolean {
  return checkToken(keys, platformKey, token, nowMs);
}

function checkToken(keys: TenantKeys, platformKey: string, token: string, nowMs: number): boolean {
  const m = /^(\d{10})\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(token ?? "");
  if (!m) return false;
  const age = Math.floor(nowMs / 1000) - Number(m[1]);
  if (age < -30 || age > CHALLENGE_TTL_SECONDS) return false;
  const expected = Buffer.from(mac(keys, platformKey, m[1]!, m[2]!), "hex");
  return timingSafeEqual(expected, Buffer.from(m[3]!, "hex"));
}

export interface WalletView {
  account: Address;
  credentialIds: string[];
  /** DR-0041: the host the wallet's passkey was made for (the browser must ask for it there). */
  rpId: string;
}

/** The wallet bound to this sender identity, if any. */
export async function walletOf(
  pool: pg.Pool,
  material: KeyMaterial,
  tenantId: string,
  senderAlias: string,
): Promise<WalletView | null> {
  const keys = new TenantKeys(material, tenantId);
  return withTenantTx(pool, tenantId, async (c) => {
    const party = await resolveAlias(c, keys, senderAlias);
    if (!party || party.status !== "ACTIVE" || !party.wallet) return null;
    const creds = await c.query<{ credential_id: string; rp_id: string }>(
      "SELECT credential_id, rp_id FROM passkey_credentials WHERE tenant_id = $1 AND smart_account = $2 AND role = 'PARTICIPANT' ORDER BY created_at",
      [tenantId, hexToBuf(party.wallet)],
    );
    return {
      account: party.wallet,
      credentialIds: creds.rows.map((r) => r.credential_id),
      rpId: creds.rows[0]?.rp_id ?? "",
    };
  });
}

/**
 * Registers a passkey wallet for an authenticated channel account. Order: verify the challenge and the
 * WebAuthn registration, refuse an account that already has a wallet, consume the token (DR-0021: before any
 * gas is spent, so one token pays for at most one deployment, and one setup per chat runs at a time), deploy
 * (idempotent) and verify the onchain key, then store the credential and bind the sender identity.
 * A failure after deployment leaves only a harmless, key-controlled account; a new setup reuses it.
 */
export async function registerWallet(
  deps: WalletDeps,
  tenantId: string,
  input: { senderAlias: string; platformKey: string; token: string; registration: RegistrationInput },
): Promise<WalletView> {
  const keys = new TenantKeys(deps.keys, tenantId);
  const now = deps.now?.() ?? Date.now();
  if (!checkToken(keys, input.platformKey, input.token, now)) {
    throw new DomainError("APPROVAL_REQUIRED", "wallet setup expired or was not started here; try again", {
      reason: "CHALLENGE_INVALID",
    });
  }
  const check = verifyRegistration(input.registration, {
    challenge: challengeOf(input.token),
    origin: deps.rp.origin,
    rpId: deps.rp.rpId,
    requireUV: true,
  });
  if (!check.ok) {
    throw new DomainError("APPROVAL_REQUIRED", `passkey registration rejected (${check.reason})`, {
      reason: check.reason,
    });
  }
  const busyKey = `${tenantId}|${input.senderAlias}`;
  if (settingUp.has(busyKey)) throw new DomainError("DUPLICATE_EVENT", "a wallet setup is already in progress");
  settingUp.add(busyKey);
  try {
    return await registerClaimed(deps, tenantId, keys, input, check.key, check.signCount);
  } finally {
    settingUp.delete(busyKey);
  }
}

async function registerClaimed(
  deps: WalletDeps,
  tenantId: string,
  keys: TenantKeys,
  input: { senderAlias: string; token: string },
  key: { qx: Hex; qy: Hex; credentialId: string },
  signCount: number,
): Promise<WalletView> {
  const existing = await walletOf(deps.pool, deps.keys, tenantId, input.senderAlias);
  if (existing) throw new DomainError("DUPLICATE_EVENT", "a wallet is already set up for this account");
  const { qx, qy, credentialId } = key;
  // Audit run-2 F-27: the client chooses the credential id, so a known one is refused before the token is used and
  // before anything is deployed. Otherwise the sponsored deployment happens and the setup that the cap counts rolls
  // back. The check inside the insert transaction below stays for a concurrent race.
  const known = await withTenantTx(deps.pool, tenantId, (c) =>
    c.query("SELECT 1 FROM passkey_credentials WHERE tenant_id = $1 AND credential_id = $2", [tenantId, credentialId]),
  );
  if (known.rowCount) throw new DomainError("DUPLICATE_EVENT", "this passkey is already registered");
  // Security scan 2026-11-26 F1: a registration (attestation "none") proves nothing about the private key, and every
  // deployed account's key is public onchain. So a setup may only create a wallet that nobody has registered yet;
  // joining an existing wallet goes through the passkey-proven link flow. Checked before the token is used and before
  // anything is deployed, and again under a lock in the insert transaction below.
  const predicted = getAddress(await deps.provisioner.accountAddress(qx, qy));
  const taken = await withTenantTx(deps.pool, tenantId, (c) => walletAlreadyClaimed(c, tenantId, predicted, qx, qy));
  if (taken) throw walletTaken();
  const claimed = await withTenantTx(deps.pool, tenantId, (c) =>
    consumeChallengeOnce(c, WALLET_TOKEN_SCOPE, input.token, CHALLENGE_TTL_SECONDS * 3),
  );
  if (!claimed) throw new DomainError("DUPLICATE_EVENT", "this wallet setup was already used");

  const account = getAddress(await deps.provisioner.provision(qx, qy));
  if (account !== predicted) throw new DomainError("CHAIN_EVIDENCE_MISMATCH", "provisioned account differs");
  const onchain = await deps.reader.accountKey(account);
  if (!onchain || onchain.qx !== qx || onchain.qy !== qy)
    throw new DomainError("CHAIN_EVIDENCE_MISMATCH", "account key onchain does not match the passkey");

  await withTenantTx(deps.pool, tenantId, async (c) => {
    // One setup per account at a time, so two concurrent setups for the same key cannot both bind it.
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`wallet-setup:${tenantId}:${account.toLowerCase()}`]);
    if (await walletAlreadyClaimed(c, tenantId, account, qx, qy)) throw walletTaken();
    const dup = await c.query("SELECT 1 FROM passkey_credentials WHERE tenant_id = $1 AND credential_id = $2", [
      tenantId,
      credentialId,
    ]);
    if (dup.rowCount) throw new DomainError("DUPLICATE_EVENT", "this passkey is already registered");
    await c.query(
      `INSERT INTO passkey_credentials (tenant_id, credential_id, smart_account, role, qx, qy, rp_id, sign_count)
       VALUES ($1, $2, $3, 'PARTICIPANT', $4, $5, $6, $7)`,
      [tenantId, credentialId, hexToBuf(account), hexToBuf(qx), hexToBuf(qy), deps.rp.rpId, signCount],
    );
    const party = await resolveAlias(c, keys, input.senderAlias);
    let mappingId: string;
    if (!party) {
      mappingId = (
        await registerParty(c, keys, input.senderAlias, {
          status: "ACTIVE",
          wallet: account,
          reason: "passkey wallet set up by the channel account (sender identity)",
        })
      ).mappingId;
    } else if (party.status === "ACTIVE") {
      throw new DomainError("DUPLICATE_EVENT", "a wallet is already set up for this account");
    } else {
      await appendMappingVersion(
        c,
        keys,
        party.mappingId,
        { status: "ACTIVE", wallet: account, reason: "passkey wallet set up by the channel account" },
        async () => {},
      );
      mappingId = party.mappingId;
    }
    // DR-0012: the wallet page lists the chats that use this wallet.
    await recordWalletIdentity(c, tenantId, mappingId, account, aliasChannel(input.senderAlias), "SETUP");
  });
  return { account, credentialIds: [credentialId], rpId: deps.rp.rpId };
}

/**
 * True when this account (or this public key) already belongs to someone: a stored passkey credential, or any chat
 * that was ever linked to it. An account that was only deployed by an earlier setup that failed before storing
 * anything stays claimable, so that setup can be retried.
 */
async function walletAlreadyClaimed(c: Tx, tenantId: string, account: Address, qx: Hex, qy: Hex): Promise<boolean> {
  const r = await c.query(
    `SELECT 1 FROM passkey_credentials
      WHERE tenant_id = $1 AND (smart_account = $2 OR (qx = $3 AND qy = $4))
     UNION ALL
     SELECT 1 FROM wallet_identities WHERE tenant_id = $1 AND smart_account = $2
     LIMIT 1`,
    [tenantId, hexToBuf(account), hexToBuf(qx), hexToBuf(qy)],
  );
  return (r.rowCount ?? 0) > 0;
}

const walletTaken = () =>
  new DomainError(
    "DUPLICATE_EVENT",
    "this passkey's wallet is already set up: sign in with it, or link this chat from a chat that already uses it",
    { reason: "WALLET_EXISTS" },
  );

/** Testnet provisioner: the relayer deploys through the factory and, with sponsorship, allowlists. */
export class RelayerAccountProvisioner implements AccountProvisioner {
  constructor(
    readonly relayer: Pick<EoaRelayer, "sendAndWait">,
    readonly reader: ChainReader,
    readonly factory: Address,
    readonly sponsorPaymaster?: Address,
  ) {}

  async accountAddress(qx: Hex, qy: Hex): Promise<Address> {
    return (await this.reader.client.readContract({
      address: this.factory,
      abi: PasskeyAccountFactoryArtifact.abi,
      functionName: "accountAddress",
      args: [qx, qy],
    })) as Address;
  }

  async provision(qx: Hex, qy: Hex): Promise<Address> {
    const account = await this.accountAddress(qx, qy);
    const code = await this.reader.client.getCode({ address: account });
    if (!code || code === "0x") {
      await this.relayer.sendAndWait({
        to: this.factory,
        data: encodeFunctionData({
          abi: PasskeyAccountFactoryArtifact.abi,
          functionName: "createAccount",
          args: [qx, qy],
        }),
        label: "createAccount",
      });
    }
    if (this.sponsorPaymaster) {
      const on = (await this.reader.client.readContract({
        address: this.sponsorPaymaster,
        abi: SponsorPaymasterArtifact.abi,
        functionName: "sponsored",
        args: [account],
      })) as boolean;
      if (!on) {
        await this.relayer.sendAndWait({
          to: this.sponsorPaymaster,
          data: encodeFunctionData({
            abi: SponsorPaymasterArtifact.abi,
            functionName: "setSponsored",
            args: [account, true],
          }),
          label: "setSponsored",
        });
      }
    }
    return account;
  }
}
