// DR-0012: one wallet per person across every chat, and one Passround username per wallet.
//
// Every change here needs two proofs at once:
//   1. the chat identity: the request comes from that chat (Mini App session, relay, or a handoff link it sent),
//      and the single-use challenge token is bound to that exact chat account;
//   2. the wallet: the wallet's own passkey signs that token's challenge (WebAuthn, user verification required),
//      and the passkey is the key the smart account holds onchain.
// A stolen chat account alone, or a passkey alone, can do nothing here. Nothing in this file moves money.
import { createHash, randomInt } from "node:crypto";
import { getAddress, type Address } from "viem";
import { assertionFromBrowser, rpOfCredential, verifyAssertion } from "@passround/chain";
import {
  aliasChannel,
  appendMappingVersion,
  bufToHex,
  claimableHandle,
  consumeChallengeOnce,
  displayUsername,
  DomainError,
  hexToBuf,
  registerParty,
  rejectStaleIntent,
  resolveAlias,
  TenantKeys,
  TERMINAL_STATES,
  usernameOfWallet,
  withTenantTx,
  type Channel,
  type Tx,
  isPassroundWallet,
  trustWallet,
} from "@passround/domain";
import { sendableNow } from "./approval.ts";
import { checkWalletToken, walletChallengeOf, WALLET_TOKEN_SCOPE, type WalletDeps } from "./wallet.ts";

/** A browser passkey assertion over the challenge of a token from POST /v1/wallet/challenge. */
export interface PasskeyProof {
  token: string;
  /** base64url credential id the browser used (PublicKeyCredential.rawId) */
  credentialId: string;
  assertion: { authenticatorData: string; clientDataJSON: string; signature: string };
}

export interface WalletIdentity {
  linkId: string;
  mappingId: string;
  channel: Channel;
  linkedVia: "SETUP" | "LINK";
  linkedAt: string;
}

export interface WalletProfile {
  username: string | null;
  identities: WalletIdentity[];
}

/**
 * Verifies the passkey proof inside the caller's transaction, consumes the token once, records the new sign
 * counter and returns the wallet the passkey controls.
 */
async function provePasskey(
  c: Tx,
  deps: WalletDeps,
  keys: TenantKeys,
  platformKey: string,
  proof: PasskeyProof,
  opts: { onlyHost?: string } = {},
): Promise<Address> {
  const now = deps.now?.() ?? Date.now();
  if (!proof || !checkWalletToken(keys, platformKey, proof.token, now))
    throw new DomainError("APPROVAL_REQUIRED", "this step expired or was not started here; try again", {
      reason: "CHALLENGE_INVALID",
    });
  if (!/^[A-Za-z0-9_-]{16,1024}$/.test(proof.credentialId ?? ""))
    throw new DomainError("APPROVAL_REQUIRED", "passkey not recognised", { reason: "CREDENTIAL_ID_INVALID" });
  const r = await c.query<{ smart_account: Buffer; qx: Buffer; qy: Buffer; sign_count: string; rp_id: string }>(
    `SELECT smart_account, qx, qy, sign_count, rp_id FROM passkey_credentials
     WHERE tenant_id = $1 AND credential_id = $2 AND role = 'PARTICIPANT' FOR UPDATE`,
    [keys.tenantId, proof.credentialId],
  );
  const cr = r.rows[0];
  if (!cr)
    throw new DomainError("APPROVAL_REQUIRED", "this passkey is not a Passround wallet passkey", {
      reason: "NO_CREDENTIAL",
    });
  const account = getAddress(bufToHex(cr.smart_account));
  const key = { credentialId: proof.credentialId, qx: bufToHex(cr.qx), qy: bufToHex(cr.qy) };
  let assertion;
  try {
    assertion = assertionFromBrowser(proof.assertion);
  } catch {
    throw new DomainError("APPROVAL_REQUIRED", "passkey response is malformed", { reason: "ASSERTION_MALFORMED" });
  }
  // DR-0041: the passkey is checked on the host it was made for (the old host during a domain move).
  const host = rpOfCredential(deps.rp, cr.rp_id);
  if (!host || (opts.onlyHost && host.rpId !== opts.onlyHost))
    throw new DomainError("APPROVAL_REQUIRED", "this passkey belongs to the other Passround address", {
      reason: "RP_ID_MISMATCH",
    });
  const v = verifyAssertion(assertion, {
    challenge: walletChallengeOf(proof.token),
    ...host,
    key,
    previousSignCount: Number(cr.sign_count),
    requireUV: true,
  });
  if (!v.ok) throw new DomainError("APPROVAL_REQUIRED", `passkey check failed (${v.reason})`, { reason: v.reason });
  // The passkey must be the key the wallet actually holds onchain, not just a row in our database.
  const onchain = await deps.reader.accountKey(account);
  if (!onchain || onchain.qx !== key.qx || onchain.qy !== key.qy)
    throw new DomainError("CHAIN_EVIDENCE_MISMATCH", "the wallet's onchain key does not match this passkey");
  // DR-0021: one scope for every wallet step, so a token and its assertion are accepted once in total.
  if (!(await consumeChallengeOnce(c, WALLET_TOKEN_SCOPE, proof.token, 900)))
    throw new DomainError("DUPLICATE_EVENT", "this step was already used; start again");
  await c.query("UPDATE passkey_credentials SET sign_count = $3 WHERE tenant_id = $1 AND credential_id = $2", [
    keys.tenantId,
    proof.credentialId,
    v.signCount,
  ]);
  return account;
}

/** Records that a chat identity uses a wallet (SETUP when it created the wallet, LINK when it joined one). */
export async function recordWalletIdentity(
  c: Tx,
  tenantId: string,
  mappingId: string,
  account: Address,
  channel: Channel,
  linkedVia: "SETUP" | "LINK",
): Promise<void> {
  await c.query(
    `INSERT INTO wallet_identities (tenant_id, mapping_id, smart_account, channel, linked_via)
     VALUES ($1, $2, $3, $4, $5)`,
    [tenantId, mappingId, hexToBuf(getAddress(account)), channel, linkedVia],
  );
}

/**
 * DR-0023: web sign-in. The same single-use wallet token and passkey proof as every wallet step, bound to the
 * fixed platform key "WEB:session" instead of a chat. Returns the wallet the passkey controls (checked onchain).
 */
export const WEB_SESSION_PLATFORM_KEY = "WEB:session";
/** DR-0028: challenges for unlinking a chat from the dashboard; a sign-in assertion cannot be reused here. */
export const WEB_UNLINK_PLATFORM_KEY = "WEB:unlink";
/** DR-0031: challenges for claiming a username from the dashboard (own scope: no sign-in or unlink reuse). */
export const WEB_USERNAME_PLATFORM_KEY = "WEB:username";
/** DR-0033: challenges for trusting someone from the dashboard (own scope: no sign-in, unlink or claim reuse). */
export const WEB_TRUST_PLATFORM_KEY = "WEB:trust";
/** DR-0031: the web identity a website-created wallet is set up under: `wb:id:wbn_<32 hex>`, one per creation. */
export const webWalletAlias = (webKey: string) => `wb:id:wbn_${webKey}`;
/** DR-0031: the platform key a website wallet's registration challenge is bound to. */
export const webWalletPlatformKey = (webKey: string) => `WEB:new:${webKey}`;

export async function proveWebSignIn(deps: WalletDeps, tenantId: string, proof: PasskeyProof): Promise<Address> {
  const keys = new TenantKeys(deps.keys, tenantId);
  return withTenantTx(deps.pool, tenantId, (c) => provePasskey(c, deps, keys, WEB_SESSION_PLATFORM_KEY, proof));
}

/**
 * DR-0022: a chat that set up its wallet before DR-0012 has no wallet_identities row, so the wallet page did not
 * list it. When that chat itself opens its wallet page (its own session or handoff), the row is added as SETUP.
 * Only the asking chat is recorded, never another alias. Idempotent: nothing happens if the chat already has
 * an active row.
 */
export async function ensureWalletIdentity(
  c: Tx,
  tenantId: string,
  mappingId: string,
  account: Address,
  channel: Channel,
): Promise<boolean> {
  const r = await c.query(
    `INSERT INTO wallet_identities (tenant_id, mapping_id, smart_account, channel, linked_via)
     SELECT $1, $2, $3, $4, 'SETUP'
     WHERE NOT EXISTS (SELECT 1 FROM wallet_identities WHERE tenant_id = $1 AND mapping_id = $2 AND unlinked_at IS NULL)`,
    [tenantId, mappingId, hexToBuf(getAddress(account)), channel],
  );
  return r.rowCount === 1;
}

// DR-0019 (scan M5): a one-time link code, issued in a chat that already uses the wallet, is the third proof
// a link needs. Without it a forwarded "wallet" page from someone else's chat could be completed by the
// victim's passkey and attach that stranger's chat to the victim's wallet.
const LINK_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L
const LINK_CODE_SECONDS = 600;

export function normalizeLinkCode(raw: unknown): string | null {
  const s = String(raw ?? "")
    .toUpperCase()
    .replace(/[\s-]/g, "");
  return /^[A-HJKMNP-Z2-9]{8}$/.test(s) ? s : null;
}

function linkCodeDigest(tenantId: string, code: string): Buffer {
  return createHash("sha256").update(`passround-wallet-link-code:${tenantId}:${code}`).digest();
}

/**
 * Issues a one-time code (10 minutes) that lets ONE more chat link to this chat's wallet. Only a chat that
 * already uses the wallet can ask for it; a newer code replaces any unused older one.
 */
export async function issueLinkCode(
  deps: Pick<WalletDeps, "pool" | "keys" | "now">,
  tenantId: string,
  input: { senderAlias: string },
): Promise<{ code: string; expiresAt: string }> {
  const keys = new TenantKeys(deps.keys, tenantId);
  return withTenantTx(deps.pool, tenantId, async (c) => {
    const party = await resolveAlias(c, keys, input.senderAlias);
    if (party?.status !== "ACTIVE" || !party.wallet)
      throw new DomainError("NOT_FOUND", "this chat has no wallet yet, so it cannot link another chat");
    return newLinkCode(c, deps, tenantId, getAddress(party.wallet), "CHAT");
  });
}

/**
 * DR-0028: a link code for the wallet a signed-in dashboard session proved with its passkey. Same code, same
 * expiry and the same rule on the other side: the new chat still needs this wallet's passkey to use it.
 */
export async function issueWebLinkCode(
  deps: Pick<WalletDeps, "pool" | "keys" | "now">,
  tenantId: string,
  account: Address,
): Promise<{ code: string; expiresAt: string }> {
  return withTenantTx(deps.pool, tenantId, (c) => newLinkCode(c, deps, tenantId, getAddress(account), "WEB_PASSKEY"));
}

async function newLinkCode(
  c: Tx,
  deps: Pick<WalletDeps, "now">,
  tenantId: string,
  wallet: Address,
  /** Audit run-2 F-26: only a code from a passkey-proven website session can name a move target. */
  issuedVia: "CHAT" | "WEB_PASSKEY",
): Promise<{ code: string; expiresAt: string }> {
  {
    const account = hexToBuf(wallet);
    let code = "";
    for (let i = 0; i < 8; i++) code += LINK_CODE_ALPHABET[randomInt(LINK_CODE_ALPHABET.length)];
    const expiresAt = new Date((deps.now?.() ?? Date.now()) + LINK_CODE_SECONDS * 1000);
    await c.query("DELETE FROM wallet_link_codes WHERE tenant_id = $1 AND smart_account = $2 AND used_at IS NULL", [
      tenantId,
      account,
    ]);
    await c.query(
      "INSERT INTO wallet_link_codes (tenant_id, code_digest, smart_account, expires_at, issued_via) VALUES ($1, $2, $3, $4, $5)",
      [tenantId, linkCodeDigest(tenantId, code), account, expiresAt, issuedVia],
    );
    return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt: expiresAt.toISOString() };
  }
}

/**
 * Links this chat identity to an existing wallet instead of creating a new one. The chat identity must not
 * already have a wallet. Afterwards payments sent from this chat are paid and approved by that wallet.
 * Needs the wallet's passkey AND a link code issued for that same wallet in a chat that already uses it.
 */
export async function linkWallet(
  deps: WalletDeps,
  tenantId: string,
  input: { senderAlias: string; platformKey: string; proof: PasskeyProof; linkCode: unknown },
): Promise<{ account: Address }> {
  const keys = new TenantKeys(deps.keys, tenantId);
  const channel = aliasChannel(input.senderAlias);
  const code = normalizeLinkCode(input.linkCode);
  if (!code)
    throw new DomainError(
      "INVALID_REQUEST",
      'enter the link code from a chat that already uses your wallet (send "wallet" there, then "Link another chat app")',
    );
  return withTenantTx(deps.pool, tenantId, async (c) => {
    const party = await resolveAlias(c, keys, input.senderAlias);
    if (party?.status === "ACTIVE" && party.wallet)
      throw new DomainError("DUPLICATE_EVENT", "this chat already has a wallet");
    const account = await provePasskey(c, deps, keys, input.platformKey, input.proof);
    const used = await c.query(
      `UPDATE wallet_link_codes SET used_at = now()
       WHERE tenant_id = $1 AND code_digest = $2 AND smart_account = $3 AND used_at IS NULL AND expires_at > $4`,
      [tenantId, linkCodeDigest(tenantId, code), hexToBuf(getAddress(account)), new Date(deps.now?.() ?? Date.now())],
    );
    if (used.rowCount !== 1)
      throw new DomainError(
        "INVALID_REQUEST",
        "that link code is wrong, used or expired; get a new one from a chat that already uses your wallet",
      );
    const reason = "chat linked to an existing passkey wallet by its owner (DR-0012)";
    const mapping = party
      ? (
          await appendMappingVersion(
            c,
            keys,
            party.mappingId,
            { status: "ACTIVE", wallet: account, reason },
            async () => {},
          )
        ).mapping
      : await registerParty(c, keys, input.senderAlias, { status: "ACTIVE", wallet: account, reason });
    await recordWalletIdentity(c, tenantId, mapping.mappingId, account, channel, "LINK");
    return { account };
  });
}

/**
 * DR-0022: the passkeys of the wallet a valid, unused link code belongs to, so the page can ask the browser for
 * exactly that wallet's passkey. A person with several Passround passkeys on one device otherwise sees identical
 * entries and can pick the wrong one. Credential ids are not secret; the code is the only input and is checked
 * like a link (rate-limited by the route).
 */
export async function linkCodeCredentials(
  deps: WalletDeps,
  tenantId: string,
  linkCode: unknown,
): Promise<{ credentialIds: string[] }> {
  const code = normalizeLinkCode(linkCode);
  if (!code) throw new DomainError("INVALID_REQUEST", "type the 8-letter code from a chat that uses your main wallet");
  return withTenantTx(deps.pool, tenantId, async (c) => {
    const r = await c.query<{ credential_id: string }>(
      `SELECT p.credential_id FROM wallet_link_codes k
       JOIN passkey_credentials p ON p.tenant_id = k.tenant_id AND p.smart_account = k.smart_account
       WHERE k.tenant_id = $1 AND k.code_digest = $2 AND k.used_at IS NULL AND k.expires_at > $3
       ORDER BY p.credential_id`,
      [tenantId, linkCodeDigest(tenantId, code), new Date(deps.now?.() ?? Date.now())],
    );
    if (!r.rowCount)
      throw new DomainError(
        "INVALID_REQUEST",
        "that link code is wrong, used or expired; get a new one from a chat that uses your main wallet",
      );
    return { credentialIds: r.rows.map((x) => x.credential_id) };
  });
}

/**
 * DR-0022: moves a chat that already has its own wallet onto another wallet of the same person (their main
 * wallet), so every chat uses one wallet. It needs four proofs at once:
 *   1. the chat itself (session or handoff, and tokens bound to this chat);
 *   2. the passkey of the chat's current wallet (`fromProof`), so a stolen chat alone cannot move it;
 *   3. the passkey of the main wallet (`proof`);
 *   4. a link code issued in a chat that already uses the main wallet (DR-0019).
 * Nothing moves money. The current wallet must be empty and have no payment still open, so no funds or
 * refunds are left behind on a wallet no chat uses any more; the owner first pays the balance to the main wallet.
 */
export async function moveWallet(
  deps: WalletDeps,
  tenantId: string,
  input: { senderAlias: string; platformKey: string; fromProof: PasskeyProof; proof: PasskeyProof; linkCode: unknown },
): Promise<{ account: Address; from: Address }> {
  const keys = new TenantKeys(deps.keys, tenantId);
  const channel = aliasChannel(input.senderAlias);
  const code = normalizeLinkCode(input.linkCode);
  if (!code)
    throw new DomainError(
      "INVALID_REQUEST",
      'enter the link code from a chat that uses your main wallet (send "wallet" there, then "Link another chat app")',
    );
  // Read outside the transaction: the chain balance of the chat's current wallet.
  const current = await withTenantTx(deps.pool, tenantId, (c) => resolveAlias(c, keys, input.senderAlias));
  if (!current || current.status !== "ACTIVE" || !current.wallet)
    throw new DomainError("NOT_FOUND", "this chat has no wallet to move; link it instead");
  const from = getAddress(current.wallet);
  const balance = await deps.reader.usdcBalance(from);
  if (balance > 0n)
    throw new DomainError(
      "POLICY_DENIED",
      `this chat's wallet still holds ${formatUsdc(balance)} USDC; pay it to your main wallet first, then move`,
      { reason: "WALLET_NOT_EMPTY" },
    );
  return withTenantTx(deps.pool, tenantId, async (c) => {
    const party = await resolveAlias(c, keys, input.senderAlias);
    if (!party || party.status !== "ACTIVE" || !party.wallet || getAddress(party.wallet) !== from)
      throw new DomainError("VERSION_CONFLICT", "this chat's wallet changed; reload and try again");
    const proven = await provePasskey(c, deps, keys, input.platformKey, input.fromProof);
    if (getAddress(proven) !== from)
      throw new DomainError("APPROVAL_REQUIRED", "first sign with the passkey of this chat's current wallet", {
        reason: "WRONG_WALLET",
      });
    const account = getAddress(await provePasskey(c, deps, keys, input.platformKey, input.proof));
    if (account === from) throw new DomainError("DUPLICATE_EVENT", "this chat already uses that wallet");
    // Drafts this chat never approved (DRAFT, APPROVAL_REQUIRED) can move no money; they are rejected below.
    // Anything signed or further along, from or to the old wallet, blocks the move until it is final.
    const notYetSigned = ["DRAFT", "APPROVAL_REQUIRED"];
    const open = await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM payment_intents
       WHERE tenant_id = $1 AND (sender_wallet = $2 OR recipient_wallet = $2)
         AND NOT (state = ANY($3)) AND NOT (sender_wallet = $2 AND state = ANY($4))`,
      [tenantId, hexToBuf(from), [...TERMINAL_STATES], notYetSigned],
    );
    if (open.rows[0]!.n > 0)
      throw new DomainError(
        "POLICY_DENIED",
        `this chat's wallet has ${open.rows[0]!.n} payment(s) still open; move it once they are done`,
        { reason: "OPEN_PAYMENTS" },
      );
    const name = await usernameOfWallet(c, tenantId, from);
    if (name)
      throw new DomainError(
        "POLICY_DENIED",
        `this chat's wallet has the username ${displayUsername(name)}; people paying it would reach a wallet no chat uses`,
        { reason: "WALLET_HAS_USERNAME" },
      );
    const used = await c.query(
      `UPDATE wallet_link_codes SET used_at = now()
       WHERE tenant_id = $1 AND code_digest = $2 AND smart_account = $3 AND used_at IS NULL AND expires_at > $4`,
      [tenantId, linkCodeDigest(tenantId, code), hexToBuf(account), new Date(deps.now?.() ?? Date.now())],
    );
    if (used.rowCount !== 1)
      throw new DomainError(
        "INVALID_REQUEST",
        "that link code is wrong, used or expired; get a new one from a chat that uses your main wallet",
      );
    const drafts = await c.query<{ intent_id: Buffer }>(
      `SELECT intent_id FROM payment_intents
       WHERE tenant_id = $1 AND sender_wallet = $2 AND state = ANY($3) ORDER BY created_at FOR UPDATE`,
      [tenantId, hexToBuf(from), notYetSigned],
    );
    for (const d of drafts.rows) await rejectStaleIntent(c, tenantId, bufToHex(d.intent_id), "SENDER_WALLET_MOVED");
    await appendMappingVersion(
      c,
      keys,
      party.mappingId,
      {
        status: "ACTIVE",
        wallet: account,
        reason: "chat moved to the owner's main wallet with both passkeys (DR-0022)",
      },
      (tx, id, reason) => rejectStaleIntent(tx, tenantId, id, reason),
    );
    await c.query(
      `UPDATE wallet_identities SET unlinked_at = now()
       WHERE tenant_id = $1 AND mapping_id = $2 AND smart_account = $3 AND unlinked_at IS NULL`,
      [tenantId, party.mappingId, hexToBuf(from)],
    );
    await recordWalletIdentity(c, tenantId, party.mappingId, account, channel, "LINK");
    return { account, from };
  });
}

/** DR-0041: challenges for moving a wallet to the new host (own scope: no sign-in, unlink or claim reuse). */
export const WEB_MOVE_PLATFORM_KEY = "WEB:move";

/** DR-0041: what a wallet move would do, shown before the passkey prompt. */
export interface WalletMovePreview {
  from: Address;
  to: Address;
  balanceMinor: bigint;
  openPayments: number;
  chats: number;
  username: string | null;
  /** DR-0046: the new wallet's own username, which it keeps showing after the move. */
  newUsername: string | null;
  /** DR-0047: how much of the balance one payment to the new wallet may carry now (payment limits). */
  sendNowMinor: bigint;
  blocked: string | null;
}

/**
 * The wallet a valid, unused move code belongs to. Audit run-2 F-26: only a code issued by that wallet's
 * passkey-proven website session counts. A code a chat issued is never the target wallet owner's consent to a move.
 */
async function walletOfLinkCode(c: Tx, deps: Pick<WalletDeps, "now">, tenantId: string, code: string) {
  const r = await c.query<{ smart_account: Buffer }>(
    `SELECT smart_account FROM wallet_link_codes
     WHERE tenant_id = $1 AND code_digest = $2 AND used_at IS NULL AND expires_at > $3 AND issued_via = 'WEB_PASSKEY'`,
    [tenantId, linkCodeDigest(tenantId, code), new Date(deps.now?.() ?? Date.now())],
  );
  return r.rows[0] ? getAddress(bufToHex(r.rows[0].smart_account)) : null;
}

/** The chats and other identities whose current mapping pays `wallet`. */
async function mappingsOf(c: Tx, tenantId: string, wallet: Address): Promise<string[]> {
  const r = await c.query<{ mapping_id: string }>(
    `SELECT v.mapping_id FROM recipient_mapping_versions v
     WHERE v.tenant_id = $1 AND v.wallet = $2 AND v.status = 'ACTIVE'
       AND v.version = (SELECT max(w.version) FROM recipient_mapping_versions w
                        WHERE w.tenant_id = $1 AND w.mapping_id = v.mapping_id)
     ORDER BY v.mapping_id`,
    [tenantId, hexToBuf(wallet)],
  );
  return r.rows.map((x) => x.mapping_id);
}

async function moveProblem(
  c: Tx,
  deps: WalletDeps,
  tenantId: string,
  from: Address,
  to: Address,
  balance: bigint,
): Promise<{ problem: string | null; reason?: string; openPayments: number }> {
  const passkeyHost = async (w: Address) =>
    (
      await c.query<{ rp_id: string }>(
        "SELECT rp_id FROM passkey_credentials WHERE tenant_id = $1 AND smart_account = $2 AND role = 'PARTICIPANT' LIMIT 1",
        [tenantId, hexToBuf(w)],
      )
    ).rows[0]?.rp_id ?? null;
  const open = await c.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM payment_intents
     WHERE tenant_id = $1 AND (sender_wallet = $2 OR recipient_wallet = $2)
       AND NOT (state = ANY($3)) AND NOT (sender_wallet = $2 AND state = ANY($4))`,
    [tenantId, hexToBuf(from), [...TERMINAL_STATES], ["DRAFT", "APPROVAL_REQUIRED"]],
  );
  const openPayments = open.rows[0]!.n;
  const no = (problem: string, reason: string) => ({ problem, reason, openPayments });
  if (from === to) return no("that is this same wallet", "SAME_WALLET");
  if (!deps.rp.legacy || (await passkeyHost(from)) !== deps.rp.legacy.rpId)
    return no("only a wallet made on the old Passround address moves", "NOT_OLD_WALLET");
  if ((await passkeyHost(to)) !== deps.rp.rpId)
    return no("move to a wallet made on the new Passround address", "NOT_NEW_WALLET");
  const moved = await c.query("SELECT 1 FROM wallet_moves WHERE tenant_id = $1 AND from_wallet = ANY($2)", [
    tenantId,
    [hexToBuf(from), hexToBuf(to)],
  ]);
  if (moved.rowCount) return no("one of these wallets has already moved", "ALREADY_MOVED");
  if (balance > 0n)
    return no(`this wallet still holds ${formatUsdc(balance)} USDC; send it all to your new wallet first`, "NOT_EMPTY");
  if (openPayments > 0)
    return no(`this wallet has ${openPayments} payment(s) still open; move once they are done`, "OPEN_PAYMENTS");
  // DR-0046: when both wallets have a username the move still goes ahead. Neither row changes (DR-0032): the new
  // wallet keeps showing its own name, and the old name keeps paying the person because it follows the move.
  return { problem: null, openPayments };
}

/** DR-0041: what moving the signed-in old wallet to the wallet of this move code would do. Moves nothing. */
export async function previewWalletMove(
  deps: WalletDeps,
  tenantId: string,
  input: { from: Address; moveCode: unknown },
): Promise<WalletMovePreview> {
  const code = normalizeLinkCode(input.moveCode);
  if (!code) throw new DomainError("INVALID_REQUEST", "type the 8-letter move code from your new wallet");
  const from = getAddress(input.from);
  const balance = await deps.reader.usdcBalance(from);
  return withTenantTx(deps.pool, tenantId, async (c) => {
    const to = await walletOfLinkCode(c, deps, tenantId, code);
    if (!to)
      throw new DomainError("INVALID_REQUEST", "that move code is wrong, used or expired; get a new one", {
        reason: "MOVE_CODE_INVALID",
      });
    const p = await moveProblem(c, deps, tenantId, from, to, balance);
    return {
      from,
      to,
      balanceMinor: balance,
      openPayments: p.openPayments,
      chats: (await mappingsOf(c, tenantId, from)).length,
      username: await usernameOfWallet(c, tenantId, from),
      newUsername: await usernameOfWallet(c, tenantId, to),
      sendNowMinor: balance > 0n ? await sendableNow(c, tenantId, from, to, balance) : 0n,
      blocked: p.problem,
    };
  });
}

/**
 * DR-0041: moves a person from a wallet made on the old host to their new wallet on the new host. It needs both
 * passkeys: the new wallet's issued the move code (a link code) on the new host, and the old wallet's signs this
 * step on the old host. The old wallet must be empty with no payment open, so nothing is left behind and no refund
 * is redirected (INV-10). Afterwards every chat that paid the old wallet pays the new one (a new mapping version,
 * so approvals that named the old wallet are void, INV-11), its username follows the recorded move, and its
 * profile, trusted people and agents are copied. Nothing here moves money.
 */
export async function moveToNewWallet(
  deps: WalletDeps,
  tenantId: string,
  input: { from: Address; proof: PasskeyProof; moveCode: unknown },
): Promise<{ from: Address; to: Address; chats: number; username: string | null }> {
  if (!deps.rp.legacy) throw new DomainError("POLICY_DENIED", "Passround is not moving to a new address right now");
  const code = normalizeLinkCode(input.moveCode);
  if (!code) throw new DomainError("INVALID_REQUEST", "type the 8-letter move code from your new wallet");
  const keys = new TenantKeys(deps.keys, tenantId);
  const expected = getAddress(input.from);
  // Read outside the transaction: the chain balance of the old wallet.
  const balance = await deps.reader.usdcBalance(expected);
  return withTenantTx(deps.pool, tenantId, async (c) => {
    const from = getAddress(
      await provePasskey(c, deps, keys, WEB_MOVE_PLATFORM_KEY, input.proof, { onlyHost: deps.rp.legacy!.rpId }),
    );
    if (from !== expected)
      throw new DomainError("APPROVAL_REQUIRED", "sign with the passkey of the wallet you are signed in with", {
        reason: "WRONG_WALLET",
      });
    const to = await walletOfLinkCode(c, deps, tenantId, code);
    if (!to)
      throw new DomainError("INVALID_REQUEST", "that move code is wrong, used or expired; get a new one", {
        reason: "MOVE_CODE_INVALID",
      });
    // One move at a time per wallet pair.
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1))", [`wallet-move:${tenantId}:${from}`]);
    const p = await moveProblem(c, deps, tenantId, from, to, balance);
    if (p.problem) throw new DomainError("POLICY_DENIED", p.problem, { reason: p.reason });
    const used = await c.query(
      `UPDATE wallet_link_codes SET used_at = now()
       WHERE tenant_id = $1 AND code_digest = $2 AND smart_account = $3 AND used_at IS NULL
         AND issued_via = 'WEB_PASSKEY'`,
      [tenantId, linkCodeDigest(tenantId, code), hexToBuf(to)],
    );
    if (used.rowCount !== 1)
      throw new DomainError("INVALID_REQUEST", "that move code was just used; get a new one", {
        reason: "MOVE_CODE_INVALID",
      });
    const username = await usernameOfWallet(c, tenantId, from);
    // Drafts the old wallet never approved can move no money; they are rejected.
    const drafts = await c.query<{ intent_id: Buffer }>(
      `SELECT intent_id FROM payment_intents
       WHERE tenant_id = $1 AND sender_wallet = $2 AND state = ANY($3) ORDER BY created_at FOR UPDATE`,
      [tenantId, hexToBuf(from), ["DRAFT", "APPROVAL_REQUIRED"]],
    );
    for (const d of drafts.rows) await rejectStaleIntent(c, tenantId, bufToHex(d.intent_id), "SENDER_WALLET_MOVED");
    const mappings = await mappingsOf(c, tenantId, from);
    for (const mappingId of mappings)
      await appendMappingVersion(
        c,
        keys,
        mappingId,
        { status: "ACTIVE", wallet: to, reason: "moved to the owner's new wallet with both passkeys (DR-0041)" },
        (tx, id, reason) => rejectStaleIntent(tx, tenantId, id, reason),
      );
    const f = hexToBuf(from);
    const t = hexToBuf(to);
    const chats = await c.query<{ mapping_id: string; channel: Channel }>(
      `UPDATE wallet_identities SET unlinked_at = now()
       WHERE tenant_id = $1 AND smart_account = $2 AND unlinked_at IS NULL RETURNING mapping_id, channel`,
      [tenantId, f],
    );
    for (const r of chats.rows) await recordWalletIdentity(c, tenantId, r.mapping_id, to, r.channel, "LINK");
    // Copied, never moved: the old rows stay as history. The new wallet's own entries win.
    await c.query(
      `INSERT INTO wallet_profiles (tenant_id, smart_account, display_name, bio)
       SELECT tenant_id, $3, display_name, bio FROM wallet_profiles WHERE tenant_id = $1 AND smart_account = $2
       ON CONFLICT DO NOTHING`,
      [tenantId, f, t],
    );
    await c.query(
      `INSERT INTO wallet_images (tenant_id, smart_account, kind, content_type, bytes, sha256)
       SELECT tenant_id, $3, kind, content_type, bytes, sha256 FROM wallet_images WHERE tenant_id = $1 AND smart_account = $2
       ON CONFLICT DO NOTHING`,
      [tenantId, f, t],
    );
    await c.query(
      `INSERT INTO trusted_wallets (tenant_id, sender_wallet, wallet)
       SELECT tenant_id, $3, wallet FROM trusted_wallets
       WHERE tenant_id = $1 AND sender_wallet = $2 AND removed_at IS NULL AND wallet <> $3
       ON CONFLICT DO NOTHING`,
      [tenantId, f, t],
    );
    await c.query(
      `INSERT INTO trusted_recipients (tenant_id, sender_wallet, mapping_id, wallet, binding_version)
       SELECT tenant_id, $3, mapping_id, wallet, binding_version FROM trusted_recipients
       WHERE tenant_id = $1 AND sender_wallet = $2 AND removed_at IS NULL AND wallet <> $3
       ON CONFLICT DO NOTHING`,
      [tenantId, f, t],
    );
    await c.query(
      `INSERT INTO agent_wallets (tenant_id, owner_wallet, agent, label)
       SELECT tenant_id, $3, agent, label FROM agent_wallets
       WHERE tenant_id = $1 AND owner_wallet = $2 AND removed_at IS NULL AND agent <> $3
       ON CONFLICT DO NOTHING`,
      [tenantId, f, t],
    );
    await c.query("INSERT INTO wallet_moves (tenant_id, from_wallet, to_wallet) VALUES ($1, $2, $3)", [tenantId, f, t]);
    return { from, to, chats: mappings.length, username };
  });
}

function formatUsdc(minor: bigint): string {
  const s = minor.toString().padStart(7, "0");
  const frac = s.slice(-6).replace(/0+$/, "");
  return `${s.slice(0, -6).replace(/^0+(?=\d)/, "")}${frac ? `.${frac}` : ""}`;
}

/**
 * Unlinks one chat identity from the wallet, proven by the wallet's passkey. The last linked chat cannot be
 * unlinked (the wallet would have no chat left to use it from).
 */
export async function unlinkIdentity(
  deps: WalletDeps,
  tenantId: string,
  input: { platformKey: string; proof: PasskeyProof; linkId: string; expectAccount?: Address },
): Promise<{ account: Address; remaining: number }> {
  const keys = new TenantKeys(deps.keys, tenantId);
  if (!/^\d{1,18}$/.test(String(input.linkId ?? ""))) throw new DomainError("NOT_FOUND", "link not found");
  return withTenantTx(deps.pool, tenantId, async (c) => {
    const account = await provePasskey(c, deps, keys, input.platformKey, input.proof);
    // DR-0028: from the dashboard, the passkey must belong to the signed-in wallet, not merely to some wallet.
    if (input.expectAccount && getAddress(input.expectAccount) !== account)
      throw new DomainError("POLICY_DENIED", "use the passkey of the wallet you are signed in to", {
        reason: "WRONG_WALLET",
      });
    const rows = await c.query<{ link_id: string; mapping_id: string }>(
      `SELECT link_id::text, mapping_id FROM wallet_identities
       WHERE tenant_id = $1 AND smart_account = $2 AND unlinked_at IS NULL FOR UPDATE`,
      [tenantId, hexToBuf(account)],
    );
    const row = rows.rows.find((x) => x.link_id === String(input.linkId));
    if (!row) throw new DomainError("NOT_FOUND", "link not found");
    if (rows.rows.length <= 1)
      throw new DomainError("POLICY_DENIED", "this is the only chat linked to your wallet; link another chat first");
    await appendMappingVersion(
      c,
      keys,
      row.mapping_id,
      { status: "REVOKED", reason: "chat unlinked from the wallet by its owner (DR-0012)" },
      async () => {},
    );
    await c.query("UPDATE wallet_identities SET unlinked_at = now() WHERE tenant_id = $1 AND link_id = $2", [
      tenantId,
      row.link_id,
    ]);
    return { account, remaining: rows.rows.length - 1 };
  });
}

/**
 * Claims a username for the wallet of this chat, proven by that wallet's passkey. One username per wallet,
 * one wallet per username; ASCII only, with reserved names refused.
 */
export async function claimUsername(
  deps: WalletDeps,
  tenantId: string,
  // A chat claims for the wallet its sender alias is bound to; the dashboard (DR-0031) claims for its signed-in wallet.
  input: ({ senderAlias: string } | { account: Address }) & {
    platformKey: string;
    proof: PasskeyProof;
    handle: string;
  },
): Promise<{ account: Address; username: string; display: string }> {
  const handle = claimableHandle(input.handle);
  if (!handle)
    throw new DomainError(
      "INVALID_REQUEST",
      "That username is not allowed. Use 3 to 20 letters, digits, '.' or '_', starting and ending with a letter or digit.",
      { reason: "USERNAME_INVALID" },
    );
  const keys = new TenantKeys(deps.keys, tenantId);
  return withTenantTx(deps.pool, tenantId, async (c) => {
    let expected: Address;
    if ("account" in input) expected = input.account;
    else {
      const party = await resolveAlias(c, keys, input.senderAlias);
      if (!party || party.status !== "ACTIVE" || !party.wallet)
        throw new DomainError("APPROVAL_REQUIRED", "set up or link a wallet first", { reason: "NO_WALLET" });
      expected = party.wallet;
    }
    const account = await provePasskey(c, deps, keys, input.platformKey, input.proof);
    if (getAddress(account) !== getAddress(expected))
      throw new DomainError("APPROVAL_REQUIRED", "use the passkey of the wallet this chat is linked to", {
        reason: "WRONG_WALLET",
      });
    const mine = await usernameOfWallet(c, tenantId, account);
    if (mine)
      throw new DomainError("DUPLICATE_EVENT", `your wallet already has ${displayUsername(mine)}`, {
        reason: "HAS_USERNAME",
      });
    const taken = await c.query("SELECT 1 FROM usernames WHERE tenant_id = $1 AND handle = $2", [tenantId, handle]);
    if (taken.rowCount)
      throw new DomainError("VERSION_CONFLICT", `${displayUsername(handle)} is taken`, { reason: "USERNAME_TAKEN" });
    await c.query("INSERT INTO usernames (tenant_id, handle, smart_account) VALUES ($1, $2, $3)", [
      tenantId,
      handle,
      hexToBuf(account),
    ]);
    return { account, username: handle, display: displayUsername(handle) };
  });
}

/** The wallet's username and the chats linked to it. */
export async function walletProfile(
  pool: WalletDeps["pool"],
  tenantId: string,
  account: Address,
): Promise<WalletProfile> {
  return withTenantTx(pool, tenantId, async (c) => {
    const username = await usernameOfWallet(c, tenantId, account);
    const r = await c.query<{
      link_id: string;
      mapping_id: string;
      channel: Channel;
      linked_via: "SETUP" | "LINK";
      created_at: Date;
    }>(
      `SELECT link_id::text, mapping_id, channel, linked_via, created_at FROM wallet_identities
       WHERE tenant_id = $1 AND smart_account = $2 AND unlinked_at IS NULL ORDER BY created_at`,
      [tenantId, hexToBuf(getAddress(account))],
    );
    return {
      username,
      identities: r.rows.map((x) => ({
        linkId: x.link_id,
        mappingId: x.mapping_id,
        channel: x.channel,
        linkedVia: x.linked_via,
        linkedAt: x.created_at.toISOString(),
      })),
    };
  });
}

/**
 * DR-0033: the signed-in wallet trusts another Passround wallet, approved with its own passkey. Payments from it to any
 * app username or phone number bound to that wallet are then direct to that wallet.
 */
export async function trustWalletWithPasskey(
  deps: WalletDeps,
  tenantId: string,
  input: { account: Address; proof: PasskeyProof; wallet: Address },
): Promise<void> {
  const keys = new TenantKeys(deps.keys, tenantId);
  await withTenantTx(deps.pool, tenantId, async (c) => {
    const account = await provePasskey(c, deps, keys, WEB_TRUST_PLATFORM_KEY, input.proof);
    if (getAddress(account) !== getAddress(input.account))
      throw new DomainError("APPROVAL_REQUIRED", "use the passkey of the wallet you are signed in to", {
        reason: "WRONG_WALLET",
      });
    if (getAddress(input.wallet) === getAddress(account))
      throw new DomainError("INVALID_REQUEST", "That's your own wallet.");
    if (!(await isPassroundWallet(c, tenantId, input.wallet)))
      throw new DomainError("NOT_FOUND", "That wallet has not joined Passround.");
    await trustWallet(c, tenantId, { sender: account, wallet: input.wallet });
  });
}
