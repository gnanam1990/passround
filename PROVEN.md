# PROVEN.md

What was actually run. A claim that is not here is not proven. Newest module last.

## M00 — repo, lift, CI (2026-11-28)

Machine: Windows 11, Node 22.23.1, pnpm 10.34.9, Foundry v1.9.0 (commit `6056c584`, pinned in `toolchain.json`).
Source baseline before the lift: `pnpm test` in the source clone at `5db6004` passed 78 files / 699 tests (exit 0).

| Command (repo root, branch `m00-lift`) | Exit | Result |
|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | lockfile in sync |
| `pnpm check:lift` | 0 | no never_copy path, no source-repo or Arc string; negative control (temp file with the Arc chain id) exits 1 |
| `pnpm verify` | 0 | pins, env, generated, hygiene: PASS |
| `pnpm format` | 0 | Prettier and `forge fmt --check` clean |
| `pnpm lint` | 0 | ESLint, 0 problems |
| `pnpm typecheck` | 0 | workspace and web app |
| `pnpm test` | 0 | Vitest: 24 files, 232 tests passed (after the review fixes; 222 before) |
| `pnpm test:contracts` | 0 | forge: 8 suites, 76 tests passed (incl. 5 invariants, 128 runs × depth 64) |
| `pnpm migrate:check` | 0 | 1 migration: up, down, re-up |
| `pnpm build` | 0 | forge build, strict generated check, web build |
| `pnpm test:web` | 0 | Playwright: 12 passed (6 flows × desktop and phone) |
| `python -I tools/vectors/verify_digest.py packages/domain/vectors/operation-digest.v1.json` | 0 | 7 PASS (2 valid, 5 invalid) |

Test-first evidence:
- `scripts/check-lift.test.mjs` failed before `scripts/check-lift.mjs` existed (module not found), then 28/29 passed with
  the real tree failing on 6 Arc chain-id lines, then 29/29 after the chain fix. After the review, 10 new cases (letter case, NUL, UTF-16, binary, CLI) failed first, then 39/39.
- `infra/db/migrate.test.ts` new tests failed on the 43-file history (`expected [ Array(43) ] to deeply equal [ '1_schema' ]`),
  then passed after the squash.

No transactions were sent. Nothing was deployed.

## M01 — spikes and constants (2026-11-28)

| Command | Exit | Result |
|---|---|---|
| `pnpm check:lift` / `verify` / `format` / `lint` / `typecheck` / `build` | 0 | clean |
| `pnpm test` | 0 | Vitest: 26 files, 250 tests passed (new: constants 15, Builder Code suffix 2, check:lift 40 in total) |
| `pnpm test:contracts` | 0 | forge: 76 passed, 1 suite skipped (the opt-in fork suite without `BASE_FORK_RPC`) |
| `BASE_FORK_RPC=https://mainnet.base.org forge test --network base --hardfork base:Denim --match-contract B20ForkTest` | 0 | 2/2: live NVDAc read through the B20 precompile; SpikeVault pull-hold-push of 0.001 NVDAc on the fork |
| `cast call` reads on Base mainnet (block ≈ 63,249,053) | 0 | policy ids, `isAuthorized`, `isPaused`, `decimals`, `uiMultiplier` for NVDAc, TSLAc, AAPLc, SNDKc (docs/SPIKES.md) |
| `cast code 0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108` on 8453 and 84532 | 0 | EntryPoint v0.8 code present on both |
| `cast logs …` on the public RPC | 1 | HTTP 429 "request limit reached" (why an RPC provider is needed) |

Test-first evidence: `packages/stocks/test/constants.test.ts` failed with "Cannot find module '../src/constants.ts'"
before the constants existed; `check:lift` tests failed (37) once `docs/SPIKES.md` joined the clean fixture, then passed.

No mainnet or Sepolia transaction was sent in M01 so far.

## M02 — stock units and eligibility (2026-11-28)

| Command | Exit | Result |
|---|---|---|
| `pnpm check:lift` / `verify` / `format` / `lint` / `typecheck` / `migrate:check` / `build` | 0 | clean |
| `pnpm test` | 0 | Vitest: 31 files, 346 tests (new: stocks units 63 + registry 7, eligibility 28, domain money 4, hygiene 9) |
| `pnpm test:contracts` | 0 | forge: 78 passed (new: `TypedData.t.sol` 2), fork suite skipped without `BASE_FORK_RPC` |
| `forge script script/TypedDataVectors.s.sol` | 0 | wrote `typed-data-vectors.json`; TypeScript `hashTypedData` gives the same ticket and verdict digests |
| `pnpm test:web` | 0 | Playwright 12 passed |

Test-first evidence: `units.test.ts` failed with "toUIAmount is not a function", `registry.test.ts` with
"Cannot read properties of undefined (reading 'load')", `eligibility.test.ts` with "Cannot find module", and
`money-hygiene.test.ts` failed on the USDC helpers in domain money code, before each implementation.

## M03 — PassroundVault (2026-11-28)

| Command | Exit | Result |
|---|---|---|
| `pnpm test:contracts` | 0 | forge: 164 passed, 2 skipped (the two opt-in fork suites without `BASE_FORK_RPC`). New: fund 23, claim 19, refund and cancel 17, owner 22 (4 from the review fixes, first failing with "PendingSignerCancelled not found"), DevToken path 1, fuzz 2, invariant suite with handler check |
| fuzz `testFuzz_fundThenSettleEverySlot`, `testFuzz_claimOutsideTheWindowReverts` | 0 | 10,000 runs each |
| invariants 1-7 (`PassroundVault.invariant.t.sol`) | 0 | 256 runs x depth 100 = 25,600 handler calls, 0 failures |
| `BASE_FORK_RPC=https://mainnet.base.org forge test --network base --hardfork base:Denim --match-contract "PassroundVaultForkTest\|B20ForkTest"` | 0 | 3/3: PassroundVault funds 3 slots of live NVDAc, a ticket claim pays 0.0005 share, a verdict and an expiry refund pay the sender, the vault ends at 0 (fork simulation) |
| `forge lint` on the new contracts | 0 | 22 warnings, all triaged in D-35 |

Gas (one measurement each, local EVM): `fund` 1 slot 215,140 (50 slots costs the same: slot states are lazy);
`claim` 183,440; `refundIneligible` 159,637; `refundExpired` 1 slot 111,687, 47 slots 1,380,392 (one transfer).

Test-first evidence: the vault test files were written before `PassroundVault.sol` existed; the claim test's expected
event order was corrected to effects-before-call before the first green run.

## M04 — Base chain layer (2026-11-28, code only; no transaction sent to any public network)

| Command | Exit | Result |
|---|---|---|
| `vitest run packages/chain/test/gift-run.test.ts` | 0 | 6/6 on anvil: two passkey accounts deployed through the factory in their first user op; A funds 2 slots in one sponsored op; B claims slot 0 with a ticket; slot 1 refunds to A after expiry; the vault ends at 0; the accounts hold no ETH (paymaster paid); `bc_passround_test` decodes from the fund, claim and refund transactions; also passes with no Builder Code |
| `vitest run packages/chain/test/base.test.ts packages/chain/test/gift.test.ts apps/api/test/config.test.ts` | 0 | 24 + 12 + 6: Base chain ids only, deployment file checks, Builder Code suffix, approve + fund batch, giftId, sponsorship required on Base |
| `vitest run packages/chain/scripts/sepolia-gift-run.test.ts` | 0 | 13: the Sepolia runner refuses bad keys (without echoing them), reused keys, http RPCs and a mainnet file; redacts the RPC URL from errors; refuses a deployment whose contracts are missing or not wired |
| `forge test --match-contract "SponsorPaymasterPolicyTest\|DeployBaseTest\|EntryPointIntegration"` | 0 | paymaster policy 12, deploy script 7, lifted EntryPoint suite 11 (now with the vault allowlisted) |

The live half of the DoD (the same run on Base Sepolia with real transaction hashes, Builder Code on BaseScan,
`deployments/base-sepolia.json`) is in `INTEGRATION.md`, M04.

Test-first evidence: `base.test.ts` failed 10 cases against the old `networks.ts`; `config.test.ts` failed on the missing
sponsorship rule; `gift.test.ts` failed with "Cannot find module './gift.ts'"; the paymaster policy test failed to
compile before `callsAllowed` existed.

## M05 — gift, claim and keeper services (2026-11-28, local chain and test database; nothing sent to a public network)

| Command | Exit | Result |
|---|---|---|
| `vitest run packages/gifts` | 0 | 58 tests on anvil + embedded Postgres: draft (split, caps, windows, audiences), passkey approval funds in one sponsored op with the Builder Code, reconciled to FUNDED with one notice; eligible claim with a WebAuthn credential gets a ticket, the claim op relays, SlotClaimed reconciled; declared US / under 18 / decline refund at once by verdict; signal US, none, XX, T1 and token policy or pause give RETRY with the slot open; audience, one-identity and 20-per-hour limits; expiry refunds once across a restart; corporate action noticed once per gift; notice back-off; 30-day purge; stats from chain events |
| `vitest run apps/api/test` | 0 | gift routes 11 (one envelope, schema validation, strict ids, the full flow over HTTP, log redaction: no compliance key, ticket signature, claim token or IP in any log line) and config 17 (gift settings) |
| `vitest run infra/db` | 0 | migrations 1 and 2 apply, roll back and reapply |

Test-first evidence: each gift test file was written before its module and first failed with "Cannot find module";
the claim tests then failed on a stale cached head in the reconciler (fixed by reading the head uncached), and the
outbox test failed on a bigint in a log field (fixed by logging strings).

## M06 — Telegram gifts and group slots (2026-11-28, local chain and test database; no real bot or group yet)

| Command | Exit | Result |
|---|---|---|
| `vitest run apps/telegram/test/gift-bot.test.ts` | 0 | 4 on anvil + Postgres with a recorded Bot API: `/give` in a group drafts and DMs the approval; once funded the card is posted once with a Claim button; a member gets a personal claim link, someone who left the group does not; a claim edits the card in place (2 of 3 left); one claim per Telegram user per gift; a refusal and an expiry DM the sender; notices are sent once; `/give` is limited per group |
| `vitest run apps/telegram/test/gift-text.test.ts` | 0 | 21: /give parsing (group, reply, link, mention, refusals with hints), escaping of names and messages, microcopy, banned phrases |
| `vitest run packages/gifts/test/telegram-links.test.ts` | 0 | 5: claim principal tokens (gift-bound, expiring, unforgeable), account directory, sender reference |

## M07 — Web gift pages (2026-11-28, Playwright against a mocked API; no real phone or passkey yet)

| Command | Exit | Result |
|---|---|---|
| `pnpm test:web` | 0 | 30 on desktop and Pixel 7: landing (hero, steps, live stats strip, hidden on error), approval (preview, risk notice, passkey approve sends the browser shape, expired), gift card (slot dots, escaped message, claim to success, fragment removed, retry with "Send it back", final refusal without the country, countdown, ended), stats and legal; each page passes axe (no serious violations), has no sideways scroll at 360 px and no banned phrase |
| `vitest run apps/api/test/gift-routes.test.ts` | 0 | 15 (2 new): browser-shaped assertions accepted for approve and claim; the receiver's key comes from the linked account; no linked account answers `NO_PASSKEY`; malformed browser assertions are refused |
| `vitest run apps/api/test/gift-pages.test.ts` | 0 | 3: every gift page gets its own nonce, the SPA CSP, no-store and no-referrer; malformed ids 404; without a built app `/` redirects to `/me` |
| `pnpm run ci` | 0 | verify, format, lint, typecheck, Vitest 529, check:lift, forge, build |

## M07b — Account pages (2026-11-28, Playwright against a mocked API; anvil + Postgres for the services)

| Command | Exit | Result |
|---|---|---|
| `vitest run packages/gifts/test/web.test.ts` | 0 | 3: link a passkey once (same key again is fine, a second key is `ALREADY_LINKED`), forged/expired link tokens, wrong challenge or origin refused; sign-in is single use, an unknown credential is `NO_PASSKEY`; holdings read on chain; a web link gift is drafted, approved and listed with per-slot states |
| `vitest run apps/api/test/web-routes.test.ts` | 0 | 2: the cookie is HttpOnly, Secure, SameSite=Strict, 30 minutes; POSTs without the site Origin get 403; holdings and gifts need the session; a forged cookie gets 401; session + link secret make the claim principal; sign-out clears the cookie |
| `vitest run apps/telegram/test/gift-bot.test.ts` | 0 | 5 (1 new): `/setup` DMs a valid personal link in a private chat and points group users to the private chat; an unlinked sender is told to send `/setup` |
| `vitest run apps/api/test/modules-load.test.ts` | 0 | 1: `pages.ts`, `me-routes.ts` and `server.ts` load from a clean checkout (no untracked `me.js`) |
| `pnpm test:web` | 0 | 46 on desktop and Pixel 7, 16 of them new: setup link (registration sent, token removed, expired and already-linked messages), sign-in then holdings with copy and QR, empty holdings, give sheet preview (split and remainder, 140 counter, over-balance refused, server cap shown), the sender's per-slot list, a link gift claimed after signing in on the page; axe, 360 px and banned phrases on each |
| `pnpm run ci` | 0 | Vitest 536, check:lift, forge, build |

## M08 — Discord and LINE gifts (2026-11-28, local chain and test database with recorded platform APIs; no real app yet)

| Command | Exit | Result |
|---|---|---|
| `vitest run apps/api/test/discord-gifts.test.ts` | 0 | 5 (one is the rate-limit test): links in card messages are defanged; `/give` answers privately with the approval link; once funded the card is posted once (notices once) with names, messages and mentions escaped; a click in that channel gets a personal claim link bound to the Discord user and channel, plus a setup link for first-timers; a click from another channel gets none; channel gifts need a server; unlinked senders are told to `/setup`; no banned phrase; PING answered only with a valid, fresh Ed25519 signature |
| `vitest run apps/api/test/line-gifts.test.ts` | 0 | 5 (one is the replay test: a redelivered event is handled once, old events dropped): `/give` in a group pushes the approval privately; the Flex card is posted once; a postback from that group gets a personal claim link opening in the phone browser (`openExternalBrowser=1` before `#p=`); another group gets none; a user who has not added the bot gets "Add me as a friend" in the group and no link; `/setup` only privately; ordinary chat ignored; no banned phrase; webhook needs the HMAC signature |
| `vitest run apps/api/test/config.test.ts` | 0 | the Discord and LINE flags are off by default and need their credentials when on |
| `pnpm run ci` | 0 | Vitest 547, check:lift, forge, build |

## Hardening — passkey setup, sessions and registration (2026-11-28)

| Command | Exit | Result |
|---|---|---|
| `vitest run packages/gifts/test/web-hardening.test.ts` | 0 | 3, written first and seen failing: a setup link works once (a second use, even with the same passkey, is `BAD_LINK`); a registration whose proof is signed by another key, over the wrong challenge or missing is `BAD_PASSKEY`, and a refused try does not use up the link; sign-out ends only that session on the server, and a re-link after support removes the old passkey ends every earlier session |
| `vitest run apps/api/test/discord-gifts.test.ts` | 0 | 5: a click in a thread whose parent is the gift's channel gets a claim link; a thread under another channel, or a body whose channel is not a thread, gets none |
| `vitest run apps/api/test/web-routes.test.ts` | 0 | link needs the proof (400 without it); after sign-out the same cookie gets 401 |
| `pnpm test:web` | 0 | 46: the setup page sends the registration and the proof assertion |
| `pnpm run ci` | 0 | Vitest 550, check:lift, forge, build |

## Integration read-only runs (2026-11-28, owner's RPC; no transaction sent)

`.env` RPC URLs were read from the environment and never printed. Mainnet block about 63,416,600.

| Command | Exit | Result |
|---|---|---|
| `cast chain-id` on `BASE_RPC_URL`, `BASE_FORK_RPC`, `BASE_SEPOLIA_RPC_URL`, `BASE_RPC_URL_PRIMARY`, `BASE_RPC_URL_SECONDARY` | 0 | 8453, 8453, 84532, 84532, 84532 |
| `cast logs --from-block <latest-1000> --address <NVDAc>` on `BASE_RPC_URL` and `BASE_SEPOLIA_RPC_URL` | 0 | 158 logs on mainnet, 0 on Sepolia; no HTTP 429 (RPC provider item) |
| `forge test --network base --hardfork base:Denim --match-contract PassroundVaultForkTest` with `BASE_FORK_RPC` from `.env` | 0 | 1/1: `test_forkFundClaimAndRefundALiveStock` passed (fork simulation) |
| `Registry.load(fetch)` with the real `fetch` and the default base URL | 0 | 1 page, 435 stocks; NVDAc `0xb200…108C`, TSLAc `0xb200…cD0`, AAPLc `0xb200…1fb`, SNDKc `0xb200…10c5`, all 8 decimals |
| `readMultiplier(client, NVDAc)` and `cast call <NVDAc> "uiMultiplier()(uint256)"` | 0 | both 1000537939576369481 |
| `corporateActions(client, SNDKc, …)` over blocks 48,416,901 to 63,416,900 (`getLogs` in 500,000-block chunks) | 0 | 2 `Announcement` events, both action `4d449eba-9206-4c35-8c1e-921c20e864d5`: "Stock Split" at block 53,298,759 (tx `0xa7bf39d2…1446`) and "8-for-1 Stock Split" at block 59,674,150 (tx `0x3f1dbf96…df65`) |
| `GET /v1/tokenized-stocks/corporate-actions/4d449eba-…` | 0 | SNDKc, `multiplier_before` 1, `multiplier_after` 8, `applied_at` 2026-11-20T05:00:00Z; both tx hashes and block numbers match the events. Onchain `uiMultiplier` = `multiplier` = 8e18 and `effectiveAt` = 1795150800 (the same instant) |
| `fetchCorporateAction(fetch, "4d449eba-…")` | error | throws `unknown corporate action status CORPORATE_ACTION_STATUS_APPLIED`: the live API prefixes the status. Open item in `INTEGRATION.md`, M02 |
| `cast chain-id --rpc-url https://sepolia-sequencer.base.org` | 1 | HTTP 403 `rpc method is not allowed`: the sequencer refuses reads; to be checked by the first Sepolia send instead |

## Fix — live corporate action status values (2026-11-28, D-75)

| Command | Exit | Result |
|---|---|---|
| `vitest run packages/stocks/test/registry.test.ts` | 1, then 0 | written first and seen failing (`unknown corporate action status CORPORATE_ACTION_STATUS_APPLIED`); after the fix 8/8: `CORPORATE_ACTION_STATUS_APPLIED` and `CORPORATE_ACTION_STATUS_ANNOUNCED` map to `APPLIED` and `ANNOUNCED`; `CORPORATE_ACTION_STATUS_UNSPECIFIED`, a bare prefix, lowercase and a missing status are refused; the short forms still work |
| `fetchCorporateAction(fetch, "4d449eba-…")` against the live API | 0 | status `APPLIED` (the SNDKc 8-for-1 split) |
| `pnpm run ci` | 0 | Vitest 551, check:lift, forge, build |

## Fix — gift operation fees follow the chain (2026-11-28, D-76)

| Command | Exit | Result |
|---|---|---|
| `vitest run packages/gifts/test/fees.test.ts` | 1, then 0 | 4, written first; 3 failed on the fixed 1 gwei / 2 gwei fees. After the fix: 2x base + priority from the RPC (0.005 gwei base gives 0.011 gwei max); the priority fee capped; the max fee clamped to the cap in a spike; `GAS_PRICE_HIGH` (503) when the base fee alone is above the cap; fixed fees only on a local chain |
| `vitest run apps/api/test/config.test.ts` | 1, then 0 | 2 new, written first and failing: Base default caps 0.1 gwei / 0.01 gwei with env overrides; the gift services get the server's gas policy |
| `forge script script/DeployBase.s.sol --rpc-url <Sepolia> --sender <deployer>` (dry-run, no broadcast, deposit 0) | 0 | 7 transactions, 8,752,885 gas, 0.0000963 ETH at 0.011 gwei; 31,710 bytes of calldata (`getL1FeeUpperBound` about 0.000003 ETH) |
| scripted gift run on a local chain, gas summed per transaction | 0 | 4,178,067 gas: two `handleOps` (account creation + passkey) 1,977,214 and 1,939,538, refund 97,113, mint 68,442, two `setSponsored` 47,880 each |
| `cast call` / `cast estimate` of `createB20(0, keccak("passround-test-stock-v1"), (1, "Passround Test Stock", "PRTST", <deployer>, 8), [grantRole MINT, grantRole OPERATOR])` from the deployer on Base Sepolia (no send) | 0 | returns `0xb20000000000000000000095149dE59BfCB3259E` (an Asset address); 255,555 gas; selector `0x62975e6a` matches the docs; the Asset variant is active on Sepolia |
| `pnpm run ci` | 0 | Vitest 557, check:lift, forge, build |

## Fix — gifts-only server (2026-11-28, D-77)

| Command | Exit | Result |
|---|---|---|
| `vitest run apps/api/test/gifts-only.test.ts` | 1, then 0 | 10 on anvil + Postgres, written first (all 9 first ones failed on `USDC_ADDRESS is required`): the config loads with only the gift settings (`payments: false`); half of the old contracts is refused; the preflight passes with no ClaimVault, registry, binding signer, payment policy or USDC check, and adds "gift vault has code" and "paymaster sponsors calls to the gift vault"; old payment routes answer 404 while health and gift stats answer 200; a Telegram update needs the webhook secret and goes only to the gift bot; start-up is refused when the gift vault or the factory has no code, the paymaster is not owned by the relayer, its gas caps are too low, or its deposit is 0 |
| `vitest run apps/api/test/setup-tenant.test.ts` | 1, then 0 | 2, written first (module missing): the tenant and one Telegram adapter are created once and a second run returns the same adapter id; no adapter without Telegram; a bad tenant id is refused |
| `pnpm run ci` | 0 | Vitest 569, check:lift, forge, build |

## Integration — Base Sepolia run (2026-11-28, chain 84532)

Every transaction succeeded (status 1). Keys, tokens and RPC URLs were never printed; the run spent about 0.00064 ETH
of the deployer's 0.1001 ETH.

| Step | Transaction | Notes |
|---|---|---|
| S3 `createB20` (PRTST, 8 decimals, MINT and OPERATOR roles to the deployer) | [`0xbbdca4d9…7c47`](https://sepolia.basescan.org/tx/0xbbdca4d998b6f4aa56bf22d81ef854853e84c3007322ad1b9f4cf92692607c47) | 252,385 gas |
| S3 `updateUIMultiplier(1.05e18, now + 120 s)` | [`0x837a72d3…283f`](https://sepolia.basescan.org/tx/0x837a72d3d1a04960b92b922b97188df4d541c1a12f41a740297a2765c970283f) | 49,476 gas; reads back 1.05e18 |
| Deploy `PasskeyAccountFactory` | [`0x6b87538e…ba7f`](https://sepolia.basescan.org/tx/0x6b87538efc77b022e4ff4790dd34d7980d8b15472a71d8effd1c708aa1ddba7f) | 1,760,042 gas |
| Deploy `SponsorPaymaster` | [`0x7782cba8…0b9d`](https://sepolia.basescan.org/tx/0x7782cba85c473ce84c53e711706ac70773a9c877cf628e98e186bdedb56d0b9d) | 1,652,479 gas |
| Deploy `PassroundVault` | [`0x1507eba5…9998`](https://sepolia.basescan.org/tx/0x1507eba5bfd2fdc4e3a92c30227c24e7b93bdedff9a16f239d7327f47ab79998) | 3,111,751 gas |
| Paymaster `setBundler(relayer)` | [`0xa2c9483e…d60e`](https://sepolia.basescan.org/tx/0xa2c9483e838acb885e74816481f0f9bbe39cc3a737e864bba136082ddc07d60e) | 47,805 gas |
| Paymaster `setCallTarget(vault)` | [`0x32a2e926…1aae`](https://sepolia.basescan.org/tx/0x32a2e92614e67c0c943f3c0b8a0ea3debc379cc48ae1840d8ecab3c3a2ab1aae) | 47,882 gas |
| Paymaster `setApproveToken(PRTST)` | [`0x8c85a2bb…c4a0`](https://sepolia.basescan.org/tx/0x8c85a2bb74d5c3786e428fc9fb4ebc4cff5da9c32100d0fae40ceaf1977ec4a0) | 47,716 gas |
| Paymaster `deposit` 0.0003 ETH | [`0xca4b3053…51a9`](https://sepolia.basescan.org/tx/0xca4b30537b12f988a07120445f4aa95bb258fca531a37c284cbf1adecbea51a9) | 55,068 gas |
| Paymaster `transferOwnership(relayer)` | [`0x868903be…2a73`](https://sepolia.basescan.org/tx/0x868903be44df6c91e3ea9bfd4114c55fa9b36eaff2cf8a19c2f9bb19b1072a73) | 47,825 gas |
| Fund the relayer 0.0003 ETH | [`0xf0197883…0d84`](https://sepolia.basescan.org/tx/0xf01978832d550b931d96123d20b392d69d2f3a7c62949e2d9f70cce827860d84) | 21,000 gas |
| Paymaster `acceptOwnership` by the relayer, sent only through the sequencer endpoint | [`0xd5487976…a1d4`](https://sepolia.basescan.org/tx/0xd54879763e24f29f8a297a55aad95163223f09fc842cb2f51afeeb863f5fa1d4) | 28,376 gas; `owner()` is the relayer |
| Gift run: mint 0.2 PRTST to account A | [`0x55e8f23a…f9f6`](https://sepolia.basescan.org/tx/0x55e8f23a08c9758d584948d0d3f55181d352a962c714e0957cfa805f3546f9f6) | account A `0xFAB9…387c` (counterfactual) |
| Gift run: fund a 2-slot gift (A's first user op, account deployed, paymaster paid) | [`0xb97c0b55…1783`](https://sepolia.basescan.org/tx/0xb97c0b55904d1f5b09ad0e9890599efe1d82ac6e6bb84fb52a93ea0c35041783) | gift `0xa8087d73…67d0`, 0.1 PRTST per slot |
| Gift run: B claims slot 0 with a ticket (B's first user op) | [`0x6acf790a…7f6c`](https://sepolia.basescan.org/tx/0x6acf790a10fa15df2d01e7ed6f969eea1198361fece39284572c2353d6417f6c) | account B `0x76f6…f3A0` |
| Gift run: `refundExpired` slot 1 after expiry (relayer) | [`0x423e07c8…c7f2`](https://sepolia.basescan.org/tx/0x423e07c8c6fcf2686457d3ae1848b87ccb3623aaeef68879644dddc8541dc7f2) | 98,033 gas |

Checks after the run (`deployments/base-sepolia.gift-run.json`): `slotState` 0 = CLAIMED (2), 1 = REFUNDED_EXPIRED (3);
balances A 0.1 PRTST, B 0.1 PRTST, vault 0; `decodedBuilderCodes` fund, claim and refund all equal `BUILDER_CODE`
(S5, onchain half); paymaster deposit 0.000277 ETH left after sponsoring two account-creating user ops.
