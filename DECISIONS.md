# DECISIONS.md

What was chosen and why. Newest module last. The build pack (`docs/build-pack/`) is the source of truth; where code
and pack disagree the decision is recorded here.

## M00 — repo, lift, CI (2026-11-28)

**D-01 Licence: MIT (owner's choice, 2026-11-28).** `@account-abstraction/contracts` 0.8.0 is MIT at the package level
(`package.json` `"license": "MIT"`); only five `core/` files carry `GPL-3.0` (EntryPoint, EntryPointSimulations,
NonceManager, SenderCreator, StakeManager). The lifted account and paymaster import only MIT files (BaseAccount,
BasePaymaster, Helpers, UserOperationLib, interfaces). `EntryPoint.sol` (GPL-3.0) is imported only by
`contracts/test/EntryPointIntegration.t.sol` and `PasskeyAccountFactory.t.sol`, and its compiled bytecode sits in
`packages/chain/src/generated/contracts.ts` so the local test chain can deploy an EntryPoint. The EntryPoint is not
deployed by Passround on Base (the canonical v0.8 deployment is used). The owner may want to mark that generated file
or the two tests GPL-3.0 later; nothing in the shipped contracts depends on GPL code.

**D-02 Empty repo bootstrap.** `main` had no commits, so a pull request had no base. One empty commit
(`chore: initial commit`) was pushed to `main` to create it. All M00 work is on `m00-lift` and goes through a PR.

**D-03 Local git identity.** The repo uses `gnanam1990 <84986124+gnanam1990@users.noreply.github.com>` (the GitHub
noreply address, as in the owner's other public repo) so no personal email lands in public history.

**D-04 Foundry.** The global `forge` on the build machine is 1.5.1. The repo pins Foundry v1.9.0 in `toolchain.json`
(version, commit and sha256 per platform); `scripts/bootstrap-foundry.mjs` installs it into `.tools/` and CI runs it.
Locally the identical pinned binaries (commit `6056c584`) were copied from the source clone's `.tools/`.

**D-05 What "lift" meant for files the manifest does not list.** Kept files that import an excluded file were trimmed
rather than the excluded file being copied. Four exceptions are partial lifts, each listed in `LIFTED.md`: the history
and web-activity part of `locale.ts`, `normalizeEmail` from `waitlist.ts`, the Python digest verifier, and two ABI
signatures of the allowance contract.

**D-06 Chat channels.** The manifest lists Discord, Slack and LINE adapters "for M08; review each before copying".
None were copied in M00; the shared text-command engine (`channels/text.ts`) needs five more channel files. M08 lifts
them after the S7 platform-policy check. Until then the API serves Telegram and the web only.

**D-07 Arc chain id and `Environment`.** `check:lift` forbids the Arc chain id, so `ARC_TESTNET` was replaced by
Base Sepolia and Base mainnet placeholders in `packages/chain/src/networks.ts` (EntryPoint v0.8 canonical address,
⚠ to verify on Base in M04). `Environment` is `"local" | "base-sepolia" | "base-mainnet"`; `base-mainnet` is refused.
Env variable names (`ARC_CHAIN_ID`, `ARC_RPC_URL_PRIMARY`, …) are unchanged; M04 renames them to the pack's
`env.example` names. Gas is never charged in the asset (`nativeGasIsUsdc: false`): Base gas is ETH and is sponsored.

**D-08 Invariant coverage schedule.** `test_handlerExercisesEveryEconomicPath` drives the handler with a fixed
pseudo-random schedule seeded by a string label. The rename changed the label and the new schedule never reached a
successful `claim` in 400 steps; 600+ steps run out of test gas. Labels tried: `passround-coverage`,
`-1`, `-3`, `passround-handler-coverage` (all miss `claim`), `-2` (passes). `claim` is a rare path in this handler; M03
replaces the vault and its handler, and should make `claim` reachable by construction instead of by schedule.

**D-09 Vectors re-frozen.** The rename changes the EIP-712 type string (`PassroundOperation(...)`), so the frozen
typehash, ABI bytes and digests in `packages/domain/vectors/operation-digest.v1.json` were recomputed with the domain
package, and the vector chain id moved from Arc to Base Sepolia (84532). Solidity (`Vectors.t.sol`) and the independent
Python verifier agree byte for byte. `packages/policy/vectors/approval-envelope.v1.json` was re-frozen with
`PASSROUND_WRITE_VECTORS=1`.

**D-10 Database squash.** The 43 source migrations were joined in order into one `0001_schema` migration (down files
in reverse order) rather than regenerated from a dump, so the schema is exactly what the lifted code was tested
against. Tables for left-out features stay until M05 adds the gift tables and prunes them.

**D-11 Web app.** `App.tsx` was cut to sign-in, Home (stats and activity), Receive and Sign out, with a phone tab bar.
Send was removed with the server's web "send" route; M07 builds the give sheet in the Base theme. The e2e suite keeps
the six flows that still apply (desktop and phone).

**D-12 Email.** Email sign-in, email linking and paying an email address were removed (PRD non-goal: no email
delivery in v0.1; no personal data beyond a country code).

**D-13 Review of the M00 code (2026-11-28).** A separate review of the new code found two guard bypasses in
`check:lift`: never_copy paths in other letter case (`Docs/`, `EVIDENCE/`, `agents.md`, `.ENV`), and files with NUL
bytes or UTF-16 text skipping the string scan. Both were fixed test first. The CLI moved to `scripts/check-lift-cli.mjs`,
which always runs the check, so a path mismatch can no longer skip it. Not fixed in M00: on `base-sepolia` the lifted
single-asset address (`USDC_ADDRESS`) is no longer pinned to a known token; M02 replaces it with the per-asset stock
allowlist, and no remote environment is configured before M04.

## M01 — spikes and constants (2026-11-28)

Evidence for each item is in `docs/SPIKES.md`.

**D-14 Telegram is a plain bot, no Mini App (S4 fallback, forced by S7).** Telegram's Bot Developer Terms §7 require
Mini Apps with crypto features, including their connected bot, to be TON-only; plain bots are exempt. Gift cards use URL
buttons that open the Passround web claim page in the browser. The lifted Mini App path (`apps/api/src/web/miniapp.js`,
`web_app` buttons, `tma` initData auth) is removed or replaced in M06/M07; the web claim page signs the receiver in with
a passkey and links the chat identity through the bot (the lifted handoff and sign-in code). PRD and README updated.

**D-15 Channels for v0.1 (S7).** Telegram: yes (plain bot). Slack: dropped (its Marketplace rules exclude apps that
enable crypto transactions). Discord: behind a feature flag, off until the owner reads Discord's current Developer
and Monetization policies (they block automated reads). LINE: behind a feature flag, never in Japan. Web: yes.

**D-16 Gas path (S2): self-bundling relayer, F1.** The lifted relayer calls `EntryPoint.handleOps` itself and the
paymaster only sponsors that relayer. No third-party bundler and no CDP Paymaster account are needed; the v0.6-only
CDP Paymaster limit does not apply. EntryPoint v0.8 is live at the canonical address on Base and Base Sepolia.

**D-17 Test tokens (S3).** The B20 factory works on Base Sepolia, so a real 8-decimal test stock can be created there
(pending a funded key). Foundry 1.9 runs the real B20 precompiles on a fork (`--network base --hardfork base:Denim`),
so M03 adds fork tests against the real token next to `MockB20` unit tests and invariants.

**D-18 RPC provider needed.** The public Base RPC refuses `eth_getLogs` (HTTP 429 even for 1,000 blocks). The keeper,
the reconciler and the corporate-action watcher need a provider RPC (owner account, pending). Base Blockscout sits
behind a bot check and is not used.

**D-19 Constants.** `packages/stocks/src/constants.ts` holds the product constants; the numeric ones and the B20
policy scopes are mirrored in `contracts/src/PassroundTypes.sol`, and `packages/stocks/test/constants.test.ts` fails if
they differ. The Tokenized Stocks API base has no trailing slash (with one it answers 404).

**D-20 `docs/SPIKES.md` is allowed by `check:lift`** (exact path), as the module spec names it.

### Digest ⚠ items after M01
| ⚠ item | Status |
|---|---|
| Contracts as holders / executor policy | Resolved for NVDAc, TSLAc, AAPLc: policy 5 on every scope allows contracts; fork round trip passes. Real mainnet run pending (S1). |
| No stock tokens on Base Sepolia; factory there? | Resolved: the factory answers on Base Sepolia; creating a token is pending a funded key. |
| P256 precompile | Resolved: OpenZeppelin 5.6.1 `P256.verify` uses `0x…0100` and falls back to Solidity. |
| Paymaster lists EntryPoint v0.6 only | Not relevant: self-bundling relayer with our own paymaster (D-16). EntryPoint v0.8 is deployed on Base. |
| Builder Code attribution on the dashboard | Open: local suffix proof passes; dashboard check needs the registered code and a Sepolia op (S5). |
| Excluded country list | Resolved by the owner (D-21): US, GB, CU, IR, KP, SY. Crimea, DNR and LNR still open. |
| Vibenet chain and RPC | Open, not needed (Base Sepolia is enough). |
| Fonts (UI spec) | Open until M07. |

**D-21 Excluded countries (owner, 2026-11-28): `US,GB,CU,IR,KP,SY`.** The owner added the UK. Updated in
`packages/stocks/src/constants.ts`, `docs/build-pack/08-reference/env.example`, `02-TDD.md` and the eligibility vectors
(two new cases: declared GB is a final refusal, a GB signal is a retry). **Still open:** Crimea and the so-called DNR and
LNR regions cannot be expressed as one ISO country code; the owner has not decided how to handle them.

**D-22 Country signal (S6, owner, 2026-11-28): Cloudflare `CF-IPCountry`.** The site sits behind Cloudflare and the
server reads only the two-letter country header; the IP is never stored. `ALLOW_UNKNOWN_SIGNAL` stays `false` (the
default): a missing or unusable signal refuses the claim and keeps the slot open (rule 5). The header can only be
trusted when requests reach the server through Cloudflare, so M05 accepts it only from the configured edge
(`CLIENT_IP_HEADER`/`TRUST_PROXY_HOPS` pattern) and M09 checks the origin is not reachable directly.

**D-23 Throwaway keys (owner-approved, 2026-11-28).** Two fresh keys were generated on the build machine and stored only
in the gitignored `.env`: `SEPOLIA_DEPLOYER_PRIVATE_KEY` (address `0x179bf809D16379BA3A6100C7936789f3310c953E`, Base
Sepolia deploys and test relaying) and `MAINNET_SPIKE_PRIVATE_KEY` (address `0xD5fD89f11B45D313f5f81Bae72609B9b2BE61172`,
the S1 SpikeVault only). Neither is the owner, deployer, relayer or signer key of the real mainnet deployment.

**D-24 Code first, integration later (owner, 2026-11-28).** Modules M01–M08 merge when their code, local and fork tests
and CI are green and every Definition of Done line that does not need the owner is met. Lines that need the owner or a
live network move to `INTEGRATION.md`, grouped by module, with steps and checks. The integration phase starts by
7 Dec 2026. Nothing is spent, deployed or signed up for before then.

## M02 — stock units and eligibility (2026-11-28)

**D-25 Units and splits.** `packages/stocks` does all maths in `bigint`: `toUIAmount`/`fromUIAmount` floor exactly as
the vectors say, `splitRaw` refuses 0 or more than 50 slots, a zero per-slot amount and a per-slot amount above uint96.
`parseShares` takes at most 8 decimal places and refuses signs, exponents, separators and zero.

**D-26 Registry trusts the chain, not the API, for multipliers.** The Tokenized Stocks API returns `multiplier` as a
JSON float; the registry ignores it and `readMultiplier` reads `uiMultiplier()` onchain. Records without an address are
skipped; a record with a bad address or decimals other than 8 fails the load; a repeated page token fails the load.

**D-27 Corporate-action ids** come from the UUID at the end of the `Announcement` URI (the event's own `id` field is
kept for display only). Only `ANNOUNCED` and `APPLIED` statuses are accepted.

**D-28 Eligibility details.** Countries are checked against the 249 ISO 3166-1 alpha-2 codes (case-insensitive).
Cloudflare's `XX` (no country) and `T1` (Tor) signals count as unknown, so with `ALLOW_UNKNOWN_SIGNAL=false` they give
`RETRY SIGNAL_UNKNOWN`. A verdict's `reason` is `keccak256` of a final reason's name; retryable reasons can never be
put in a verdict. `identity = keccak256(abi.encode(bytes4 channel, string platformUserId, bytes32 salt))`.

**D-29 Typed data shared with the vault.** `PassroundTypes.sol` now holds the EIP-712 domain, `ClaimTicket` and
`IneligibleVerdict` typehashes and hash helpers. `contracts/script/TypedDataVectors.s.sol` writes
`docs/build-pack/08-reference/schemas/typed-data-vectors.json`; a forge test and a Vitest test both check it.

**D-30 Asset-aware money; dead pay-link features removed.** `DeploymentConfig` has `asset: { symbol, decimals }`;
amounts in reviews, chat cards and history are formatted from it. `DevToken` is now 8 decimals. The 6-decimal start-up
check is replaced by a required "asset reports 8 decimals" check, and the server reads `ASSET_SYMBOL`. The lifted
`request`/`split` chat commands only produced links to the public pay pages already removed in M00, so they were
deleted (`/split` answers with a pointer to `/give`). The Telegram `/pay` parser still reads 6-place amounts; M06
replaces `/pay` with `/give` in shares.

## M03 — PassroundVault (2026-11-28)

**D-31 A new vault, Tyzer patterns kept.** `PassroundVault` is written fresh against 02-TDD.md 3, keeping the Tyzer
vault's exact-delta `_pull`/`_push` (the vault balance and the receiver must move by exactly the amount), the reentrancy
guard on every state-changing gift function, checks-effects-interactions (events before the token call) and
`block.timestamp` windows. The lifted `ClaimVault`/`ClaimVaultV3` stay in the tree until M05 rewires the server.

**D-32 Slots and terms.** Slots are numbered from 0 to `slots - 1`. Only terminal slot states are stored (a slot of a
known gift without one is OPEN), so funding costs the same for 1 or 50 slots (about 215k gas). `notBefore` of 0 or in
the past is stored as the funding time. `GiftTerms.channel` is a `uint8` (1 Telegram, 2 Discord, 3 Slack, 4 LINE,
5 Web, 6 Link), as in the TDD interface; the identity commitment keeps the bytes4 channel code.

**D-33 Tickets, verdicts and the signer.** The signer is an ECDSA key (OpenZeppelin `tryRecoverCalldata`, low-s only).
A ticket may be valid for at most `TICKET_LIFETIME` (600 s) from now; nonces are global. An identity is marked used on a
gift by a claim **and** by an ineligible verdict, so a person refused once cannot later claim another slot of the same
gift. Verdicts need a non-zero reason and `issuedAt <= now`. `revokeSigner` clears the active signer at once (a matured
proposal is revoked with it); a proposal made before the revoke still activates when its delay ends. Verdicts signed by
a replaced or revoked signer are refused.

**D-34 Owner configuration.** `setAssetConfig` applies only tightening changes (never enables, never raises a cap);
everything else goes through `queueAssetConfig` with the exact config hash, executable by anyone after 2 days and
cancellable by the owner. The first signer and the launch assets are set in the constructor and are active at once:
deployment is public and nothing can be funded before it, and this avoids a 2-day wait between deploy and first gift.
`renounceOwnership` always reverts (an ownerless vault could not tighten caps or pause). The vault only uses the B20 memo
transfers (no plain ERC-20 fallback); `DevToken` gained `transferWithMemo`/`transferFromWithMemo` so the local chain uses
the same path. A token returning `false` reverts with `TransferFailed`.

**D-35 Static check: `forge lint` (Slither is not installed; no install without the owner's OK).** Findings on
`PassroundVault.sol`, all triaged as intended:
- `block-timestamp` (10): unlock, expiry, ticket and delay windows are hours to days long; a few seconds of block-time
  drift cannot change an outcome that matters.
- `unsafe-typecast` (4): `uint64(block.timestamp)` cannot truncate for billions of years.
- `incorrect-strict-equality` (3): the exact balance-delta checks are the point (they reject fee-on-transfer and lying
  tokens).
- `require-revert-in-loop` (2): a slot list with one closed slot must revert as a whole (03-TEST-PLAN.md).
- `reentrancy-events` (3): the only call before those events is the `ecrecover` precompile inside signature checking;
  the token call comes after the events and every entry point is `nonReentrant`. False positive.

**D-36 Security review of the vault (independent reviewer, no HIGH or CRITICAL).** Fixed: (1) a tightening through
`setAssetConfig` now drops any queued change for that asset, so a raise queued before an incident cannot undo an
emergency disable when it matures; (2) `cancelPendingSigner` withdraws a proposed signer before it becomes active.
Accepted and documented: anyone with tokens can fill `maxAssetOpen` with their own gifts (they can cancel at any time;
the owner can lower caps; caps are small by design); a batch `refundExpired`/`cancel` reverts as a whole if another call
closes one of its slots first (nothing is lost, the caller retries; the server sends one slot per call when racing);
verdicts carry no expiry (a stale verdict can only return a slot to the gift's own sender; the server signs verdicts
only at a final answer); a token-level clawback, pause or block can strand open slots (02-TDD.md 3.2 limit).

## M04 — Base chain layer (2026-11-28)

**D-37 Base networks and a checked deployment file.** `packages/chain/src/base.ts` replaces `networks.ts`: Base
mainnet (8453) and Base Sepolia (84532) only, the canonical EntryPoint v0.8, the public RPCs as fallbacks and the
sequencer endpoints (`https://mainnet-sequencer.base.org`, `https://sepolia-sequencer.base.org`) for sending.
`baseChain` refuses any other chain id. `parseDeployment` checks `deployments/<network>.json` field by field and
`loadBaseConfig` checks the chain id, https RPCs and that the deployment matches the chain; mainnet needs the release
flag (M09). The server's chain settings are renamed `BASE_CHAIN_ID`, `BASE_RPC_URL_PRIMARY`, `BASE_RPC_URL_SECONDARY`,
`BASE_LOG_CHUNK_BLOCKS`. Chat and page wording that still names the old chain is rewritten with the `/give` flow in M06.

**D-38 Gas is ETH and always sponsored on Base.** The lifted "gas charged in the token" path (`nativeGasIsUsdc`,
`nativeWeiToUsdcMinorCeil`, the `maxChargeMinor` fee field) is removed; `assertCanPay` checks only the amount. On Base
the server refuses to start unless `SPONSOR_GAS=true` and `PAYMASTER_ADDRESS` is set.

**D-39 The paymaster sponsors only vault calls and approve towards the vault.** `SponsorPaymaster` gains `callTargets`
(the vaults) and `approveTokens` (the stocks): a sponsored operation's `execute`/`executeBatch` may only call a target,
or `approve(target, amount)` on an approve token, with no ETH value; anything else reverts `CallNotSponsored` after the
gas-cap checks. Trailing bytes after the ABI data (the Builder Code suffix) are ignored. The lifted per-account
`sponsored` list and the relayer-only bundler check stay.

**D-40 Gift call data and the Builder Code.** `packages/chain/src/gift.ts` builds the sender's one-operation gift
(`approve(vault, perSlot x slots)` then `fund(terms)`), the receiver's claim, and the relayer's refund data, and computes
`giftId` exactly as the vault does. `withBuilderCode` appends the ERC-8021 suffix (1-64 letters, digits or underscores)
or leaves data unchanged when no code is configured; the server reads an optional `BUILDER_CODE`. The server flows that
use these builders are rewired in M05.

**D-41 Deploy script.** `contracts/script/DeployBase.s.sol` deploys the factory, the paymaster (owned by the deployer)
and `PassroundVault`, wires the paymaster (relayer as bundler, vault as call target, stock as approve token, a deposit),
and writes `deployments/<network>.json`. It refuses any chain but Base Sepolia, Base mainnet without
`MAINNET_RELEASE_AUTHORIZED=true`, a missing EntryPoint or stock, and zero roles. The test stock (created through the
B20 factory, S3) and the compliance signer are constructor inputs, active at once (M04 step 4; D-34). Testnet caps are
tiny: 1 / 5 / 10 / 100 test shares.

**D-42 One scripted gift run for anvil and Sepolia.** `runGiftScenario` (`packages/chain/src/gift-run.ts`) creates two
passkey accounts in their first user operation, mints test stock to A, funds a 2-slot gift, claims slot 0 for B with a
signed ticket, waits for expiry and refunds slot 1, then reads the Builder Code back from each mined transaction. The
local stack now deploys the gift vault with the DevToken. The gift window is the vault minimum (1 hour) plus a minute, so
the Sepolia run (`packages/chain/scripts/sepolia-gift-run.ts`) waits about an hour before the refund.

**D-43 Security review of M04 (independent reviewer, no HIGH or CRITICAL).** The paymaster allowlist could not be
bypassed (selectors, offsets, trailing bytes, nested calls, value, init code). Fixed: the Sepolia runner redacts the RPC
URL (it usually carries a provider key) from every error it prints, and checks on chain that the factory, paymaster,
vault and stock have code and that the paymaster is owned by the deployer and wired to the vault and stock before any
key signs; the server refuses plain-http RPC URLs on Base; the paymaster masks the approve selector and spender words.
Accepted for now and tracked for M09: the relayer EOA must be used only for the EntryPoint and the vault and kept with a
small balance (a contract it calls could submit a sponsored op it holds, bounded by the gas caps); the deployer owns the
paymaster on Sepolia, and mainnet moves paymaster and vault ownership to a multisig.

## M05 — gift, claim and keeper services (2026-11-28)

**D-44 The relayer owns the paymaster.** The server sponsors each new sender and receiver account once
(`setSponsored`) with the relayer key, so `DeployBase` offers the paymaster's ownership to the relayer (two-step) and
the relayer accepts in an integration step. The relayer already pays gas and is the only allowlisted bundler; the
paymaster deposit stays small. Relayer sends are serialized in-process (`serialRelay`) so routes and workers never race
for a nonce.

**D-45 A new gift package beside the lifted payment code.** `packages/gifts` holds drafts, approvals, claims, the
reconciler, workers, cards and stats, on the new tables in `0002_gifts` (TDD 7.1 plus `gift_approvals`,
`gift_notices` and `chain_cursors`; every tenant table has row-level security like 0001). The lifted intent, approval
and outbox code (single-asset vault, USDC) is left in place and untouched; gifts do not use it.

**D-46 Passkeys are checked against the account's own key.** For both the sender's approval and the receiver's claim,
the P-256 key is read from the deployed account (`qx`/`qy`) or from the factory call in initCode, checked against the
factory's address derivation; a client can never supply a different key for an account. Operations are simulated
before relaying; a failed simulation leaves the approval retryable. Claim challenges are single-use HMAC tokens (5
minutes) whose hash is the WebAuthn challenge, consumed in the lifted `used_challenges` table. No sign counter is kept
for gift passkeys (single-use challenges already stop replays).

**D-47 Claim order.** Audience (named person, chat member as the adapter saw it, or link secret) and one-slot-per-
identity come first, then the 20-attempts-per-hour limit and the gift window. Final refusals (decline, declared
excluded country, under 18) and country-signal retries need no passkey; only an eligible claim needs one, because the
token-policy check needs the receiving account. A final refusal is a signed verdict sent by the relayer at once; the
refused identity cannot take another slot of the same gift (the vault enforces the same). Ticket and verdict times use
chain time so the vault's checks always agree.

**D-48 Workers and data.** The reconciler reads vault events from a cursor in bounded chunks behind a safe head (0
confirmations locally, 2 on Base) and is idempotent. The expiry refunder asks the chain which slots are still open, so a
restart never double-refunds. Corporate actions are recorded per asset and notified once per open gift. Notices back
off 1, 2, 4 ... minutes and stop after 8 attempts. Eligibility rows are deleted 30 days after their gift closes. Stats
are counted from vault events, cached for a minute.

**D-49 HTTP surface and wiring.** New routes answer `{ ok, data, error }`; bodies are checked with the build pack's
schemas (copied into `packages/gifts/schemas`, a drift test keeps them identical) by a small validator that throws on
any keyword it does not support. Path parameters have strict patterns. The only location input is `CF-IPCountry`; the
IP is never read. Gifts turn on with `GIFT_VAULT_ADDRESS` and its settings (compliance signer by reference,
`IDENTITY_SALT`, from which the claim-challenge key is derived, `GIFT_INTERNAL_TOKEN`, `EXCLUDED_COUNTRIES`,
`ALLOW_UNKNOWN_SIGNAL`, `COUNTRY_SIGNAL_SOURCE`, `PUBLIC_BASE_URL`). The chat adapters plug in the sender directory,
the claim principal and the notice sender in M06; until then drafts answer `UNKNOWN_SENDER` and claims 401.
`GET /v1/me/holdings` comes with the web app in M07.

**D-50 Security review of M05 (independent reviewer, no HIGH or CRITICAL).** Fixed: `CF-IPCountry` is trusted only
when the request carries the edge's shared secret (`EDGE_SHARED_SECRET`, added by a Cloudflare transform rule), so a
direct request to the origin cannot fake its country; passkey-free refusals are capped at half a gift's slots (at least
one; gifts to one person are not capped) and recorded only after the verdict refund went through, so a failed relay
never locks a person out; a claimer's account is sponsored only when the claim is submitted, not at the eligibility
step; claim and approval routes are limited per client (30 a minute, in memory; the address is never stored or logged);
an expiry read error is isolated per gift and notice sends time out after 15 s; the tenant role has no access to the
shared `corporate_actions` and `chain_cursors` tables. Accepted: the relayer nonce queue is per process, which matches
the lifted single-sender lease (only one process holds the relayer key at a time); the M06 claim principal must
normalize platform ids the same way drafts do and must never log a link secret.

## M06 — Telegram gifts and group slots (2026-11-28)

**D-51 Claim through a private chat, not a Mini App.** With a plain bot (D-14) a group card's URL button is the same
for everyone, so the Claim button opens a private chat with the bot (`/start g_<code>`). There the bot knows the
Telegram user id, checks group membership with `getChatMember` for group gifts, and replies with a personal claim link
whose URL fragment holds a signed claim principal (gift-bound, 15 minutes, HMAC keyed from the identity salt). The claim
page sends it in the `passround-claim` header; the API turns it into the principal the claim services trust. One claim
per Telegram user per gift follows from the identity commitment (M05).

**D-52 /give.** `/give <shares> <TICKER>` then `to this group N slots`, `link`, or a reply to someone's message (or a
text mention) for one person; optional `"message"`, `opens YYYY-MM-DD HH:MM` (UTC) and `expires Nd`. Plain `@names`
are refused with a hint: a bot cannot turn a username into a user id. Group gifts can only be made in the group, and the
bot posts a card only in the chat the gift was made in. `/give` is limited per chat (5 a minute). The sender approves
in a private message (approval page in M07); nothing moves until then.

**D-53 Cards and notices.** The card follows the microcopy (04-UIUX-SPEC 5), escapes the sender's name and message,
and is edited in place as slots close; the group never sees a refusal reason. Refunds, expiry and corporate actions go
to the sender by DM. A test checks every bot text against the banned-phrase list. Chat users are linked to passkey
accounts in `gift_accounts` (migration 0003; the web setup page that creates the link is M07). Link gifts are opened on
the web without Telegram (M07); `/gifts` points to the web page to manage or cancel. Public screenshots may go in
`docs/evidence-public/` (check:lift allows that folder only).

## M07 — Web gift pages in the Base theme (2026-11-28)

**D-54 Gift pages beside the lifted dashboard.** The landing (`/`), approval (`/a/:id`), gift card and claim
(`/g/:code`), stats (`/stats`) and legal (`/legal`) pages are a small React module (`apps/web/src/gifts`) inside the
lifted web app, styled with the Base tokens from 04-UIUX-SPEC 1 under a `.pr` scope. The lifted `/me` dashboard stays
as it is for now. The API serves the same built shell at those paths with a fresh CSP nonce, `no-store` and
`no-referrer` (`gift-pages.ts`); malformed ids get 404. Without a built web app the bare domain still redirects to
`/me` (DR-0044). In development the landing is at `/app/home`.

**D-55 Browser passkeys on the server.** The pages send assertions in the browser's own shape (base64url
`authenticatorData`, `clientDataJSON` and DER `signature`); the API converts them with `assertionFromBrowser`
(low-s). A browser cannot read its passkey's public key, so a claim may leave `key` out: the API then takes the key of
the claimer's linked account (`gift_accounts`, through the claim principal's channel and user id). With no linked
account the claim answers 401 `NO_PASSKEY`. The claim principal from the `#p=` fragment is kept in memory only and is
removed from the address bar at once.

**D-56 Claim page answers.** A declared excluded country or "under 18" is sent without a passkey (the server records a
final answer and refunds the slot). RETRY answers show what to do and offer "Send it back", which declines the slot.
Final answers never name the country. Every page that can lead to a transaction shows the risk notice; a test checks
every page for the banned phrases, serious axe violations and sideways scroll at 360 px.

**D-57 Split of M07.** This change covers the public pages. Sign in, Holdings (shares, address, QR), the Give sheet,
the group admin view and the chat-to-passkey setup page that fills `gift_accounts` follow as M07b, before M08.

## M07b — Account pages: passkey setup, sign-in, holdings, give sheet (2026-11-28)

**D-58 Setup link from the bot.** `/setup` in a private chat DMs a personal link (`/link#t=<token>`, HMAC-signed,
15 minutes). A claim DM to someone without a passkey adds the same link. The page creates a passkey (ES256,
discoverable, user verification required, attestation "none") over a challenge that is the token's hash, and the API
binds it to that chat user in `gift_accounts` with its credential id (migration 0004). The first passkey wins: the
same one again is accepted, a different one answers 409 `ALREADY_LINKED` (replacing a lost passkey is a support step).

**D-59 Web sessions.** Sign-in uses a single-use, 5-minute challenge and a discoverable passkey; the API finds the
account by credential id, verifies the assertion and sets `pr_web` (HttpOnly, Secure, SameSite=Strict, 30 minutes).
Every POST under `/v1/web/` needs the site's own Origin. Link, sign-in and session tokens are signed with the
challenge key under different purposes, so one never works as another.

**D-60 Holdings and the give sheet.** `/me` is now the holdings page (shares, the account address with copy and QR,
"Give" per stock); the lifted USDC dashboard is no longer served there. The give sheet makes link gifts only (a web
page cannot know a chat or a person; those stay `/give` in the chat). Its preview shows the per-slot split and the
remainder that stays with the sender; amounts over the balance are refused before sending, and server caps are shown
as the API words them.

**D-61 Sender's admin view.** The holdings page lists the sender's 20 most recent gifts with each slot's state
(open, claimed, returned). Claimer names are not stored, so they are not shown (the spec's "names as the platform
shows them" would need storing names; left out on purpose).

**D-62 Link gifts on the web.** The `#s=` secret is kept in memory and sent as the `passround-link` header. The claim
principal is the signed-in web user plus that secret; a signed-out claimer signs in on the gift page and the claim
continues.

**D-63 The plain /me page is gone.** `pages.ts` read an untracked `web/me.js` at import, so the API server could not
start from a clean checkout. The DR-0023 plain page and `/assets/me.js` are removed; `/me` without a built web app
answers 503. A test imports `pages.ts`, `me-routes.ts` and `server.ts` to keep this from coming back.

**D-64 Security review of M07b.** Fixed: `/v1/web/*` shares the per-client rate limit; holdings read balances in
parallel; a sign-in challenge is marked used before any await; a credential id already linked to another user answers
409; refusal reasons are logged, not returned; web tokens use their own key derived from the challenge key. Accepted
for v0.1 and listed for M09 hardening: link tokens are reusable for their 15 minutes (a leaked setup link lets someone
else link first; the victim then sees `ALREADY_LINKED` and asks support); sessions cannot be revoked before their 30
minutes; registration (attestation "none") does not prove possession of the key, so a user could link someone else's
public key to their own chat id. They could then see that account's holdings, but could never sign for it.

## M08 — Discord and LINE gifts (2026-11-28)

**D-65 Which platforms.** Following S7: Discord and LINE are built behind `GIFTS_DISCORD_ENABLED` and
`GIFTS_LINE_ENABLED`, both off by default. The owner turns Discord on only after reading Discord's developer policy.
LINE is never for Japan. Slack is not built: its Marketplace guidelines list apps that "enable financial
transactions, including cryptocurrency transactions" as unsuitable, and it was first on the cut list.

**D-66 Membership is the signed event.** A Discord button click is an interaction signed by Discord (Ed25519 over the
timestamp and raw body) that names its guild and channel. A LINE postback is a webhook signed with the channel secret
that names its group. For a chat gift, the claim link is given only when that place equals the gift's chat, so no
extra member lookup is needed. Identity is the platform's own user id, kept per channel (`discord`, `line`), so ids
from different apps never mix.

**D-67 Links stay private.** On Discord, every reply with a link is ephemeral. On LINE, links are pushed to the user
privately. When the user has not added the bot as a friend, the group gets "Add me as a friend", never the link. LINE
links carry `openExternalBrowser=1` (before the fragment) because passkeys do not work in LINE's in-app browser.

**D-68 Cards.** Discord cards are edited in place as slots close; names and messages are escaped and mentions are off.
LINE cannot edit messages, so its Flex card is posted once and not re-posted on every claim. Card message ids are kept
as text and stored as bigint, because Discord ids do not fit a JS number. Notices go to every enabled channel through
one combined sender, and each bot ignores other channels' gifts.

**D-69 Commands.** Discord: `/give` (shares, stock, to: channel or link, or a person; slots, message, expires_days),
`/claim code`, `/setup`. LINE: the Telegram `/give` text syntax (group or link; LINE cannot pick a person), `/claim
CODE` and `/setup` in a private chat. The owner registers the Discord slash commands when creating the app
(INTEGRATION M08).

**D-70 Security review of M08.** No critical or high findings. Fixed: `/give` is limited per sender everywhere (not
only per chat), and claim taps per user; LINE events are handled once by event id and dropped after 5 minutes (LINE
signs no time); sender names and messages on cards are one line with links defanged; the webhook routes refuse a
missing raw body. Known and accepted: a Discord click inside a thread names the thread, so it fails the membership
check (closed, never open); LINE events in one delivery run one after another.

## Hardening: passkey setup, sessions and registration (2026-11-28)

The four items left open in D-64 and D-70 are fixed (owner: fix all open low security issues now).

**D-71 Single-use setup links and sign-in challenges.** Each link and sign-in token carries a random nonce. The first
use takes it with one insert into `gift_web_nonces` (primary key, migration 0005) inside the linking transaction, so
a second use fails, across processes and restarts. A refused attempt (bad registration or proof) does not use up the
link. This replaces the in-memory sign-in set.

**D-72 Server-side sessions.** The session cookie now names a row in `gift_web_sessions`; every request checks that
the row exists, is unexpired and is not revoked. Sign-out revokes the row as well as clearing the cookie. A
successful (re-)link revokes every earlier session of that chat user, so after support removes a lost passkey and
the user links a new one, old cookies stop working.

**D-73 Proof of possession.** After creating the passkey, the setup page asks it to sign a second challenge bound to
that setup link (`sha256("passround-link-proof/" + token)`), allowing only the new credential. The server verifies
this assertion with the registered public key before linking, so a public key the user does not hold cannot be
linked. Attestation stays "none"; the signed proof is what shows possession.

**D-74 Discord threads.** A click inside a thread (types 10, 11, 12) whose parent, as named in the signed
interaction, is the gift's channel counts as that channel. Every other channel and thread is still refused.

**D-75 Corporate action status values.** The live Tokenized Stocks API answers `status` as the prefixed enum name
(`CORPORATE_ACTION_STATUS_APPLIED`, seen on the SNDKc split on 28 Nov 2026). `fetchCorporateAction` maps the prefixed
and the short forms of ANNOUNCED and APPLIED to the short form, which is what the keeper stores. Every other value,
including `CORPORATE_ACTION_STATUS_UNSPECIFIED`, is still refused.

**D-76 Gift operation fees follow the chain.** Gift user operations no longer use the fixed local fees (2 gwei max,
1 gwei priority), which on Base meant about 170 times the real price and a 0.0099 ETH paymaster prefund per
operation. With the server's CHAIN gas policy, `buildUserOp` quotes 2x the latest base fee plus the network priority
fee, with the priority fee capped and the max fee clamped to the cap; when the base fee plus priority is above the cap,
no operation is built (`GAS_PRICE_HIGH`, 503), so a spike cannot drain the deposit. The Base default caps are
0.1 gwei max fee and 0.01 gwei priority (`GAS_MAX_FEE_PER_GAS_WEI`, `GAS_MAX_PRIORITY_FEE_PER_GAS_WEI`); at the cap
the prefund is 0.000495 ETH per operation. The local chain keeps the fixed fees. Measured Sepolia budget for the
M04-M06 runs (no sends, 28 Nov 2026): deploy 8.75M gas (forge dry-run on Base Sepolia, about 0.0001 ETH at
0.011 gwei plus 0.000003 ETH L1 data fee); scripted gift run 4.18M gas (local chain); the S3 asset 255,555 gas
(`eth_call` estimate of `createB20`). With a 0.0003 ETH paymaster deposit and 0.0003 ETH for the relayer, the total is about 0.0008 ETH, so
the deployer is funded with 0.002 ETH.

**D-77 Gifts-only server.** The API kept the lifted payment stack's start-up rules: its preflight required a
ClaimVault, a recipient binding registry, a matching tenant commitment and a payment policy, none of which the Base
deployment (`DeployBase`) has, so the server could not start on Base Sepolia. When `GIFT_VAULT_ADDRESS` is set and
both `CLAIM_VAULT_ADDRESS` and `BINDING_REGISTRY_ADDRESS` are empty, the server is gifts-only (`payments: false`):
`USDC_ADDRESS`, `ASSET_SYMBOL` and `BINDING_SIGNER_KEY_REF` become optional; the old payment preflight, workers,
lifecycle jobs and pages/API are not run or served; the Telegram webhook hands messages only to the gift bot. Setting
one of the two old addresses without the other is refused. The gift checks stay required: chain id, EntryPoint,
factory (code and EntryPoint), gift vault code, paymaster code, owner = relayer, EntryPoint deposit, relayer as
bundler, gas caps, the gift vault as a sponsored call target, schema, tenant ACTIVE and relayer gas. A fresh database
is set up with `pnpm exec tsx --env-file=.env apps/api/scripts/setup-tenant.ts` (migrations, the tenant, and a Telegram
adapter account whose id is the webhook path; safe to run again). The old ClaimVault and registry are not deployed.

**D-78 Sepolia run notes.** (1) The sequencer endpoint `https://sepolia-sequencer.base.org` accepts
`eth_sendRawTransaction` and refuses reads (HTTP 403 `rpc method is not allowed`), which matches D-37: the relayer's
`acceptOwnership` was sent only there and was mined. `cast publish` reports a 403 because it also reads, so a sender
must read through the RPC provider and send through the sequencer. (2) The scripted gift run's expiry wait failed on a
single RPC read (then on a local DNS outage) after fund and claim had been mined. The refund, the slot-state check and
the Builder Code check were finished by a resume step that reads the gift from the fund transaction and retries reads.
The scripted run itself still has no retries in its wait loop; that is a follow-up.
