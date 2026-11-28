# Spikes S1–S8 (M01)

Each spike: question, what was run, result, evidence, decision. Read-only chain calls used the public RPCs
(`https://mainnet.base.org`, `https://sepolia.base.org`) with the pinned `cast`/`forge` 1.9.0 on 2026-11-28 (mainnet
block ≈ 63,249,053). **Status:** DONE = answered; PARTIAL = the code-level half is proven; the live half is in `INTEGRATION.md` (D-24).

## S1 — Can a vault contract hold and move a real stock token? — PARTIAL (strong yes)
- **Run:** for NVDAc `0xb200…108C`, TSLAc `0xb200…cD0`, AAPLc `0xb200…1fb`: `policyId(scope)` for the sender, receiver
  and executor scopes; `PolicyRegistry.policyExists` / `isAuthorized` for a contract address (EntryPoint v0.8) and a
  fresh address; `isPaused(TRANSFER)`; `decimals()`.
- **Result:** all three tokens use **policy 5** for all three transfer scopes; it exists, is not composite, has an issuer
  admin (`0xEC0F…2812`), and **authorizes both a contract and a fresh address** (it behaves as a blocklist).
  Transfers are not paused; decimals are 8.
- **Fork proof:** `contracts/test/fork/B20Fork.t.sol` on a Base mainnet fork (`--network base --hardfork base:Denim`):
  a plain `SpikeVault` contract pulled 0.001 NVDAc with `transferFromWithMemo`, held it (exact balance delta) and pushed
  it to a third address with `transferWithMemo`. 2/2 tests pass (units minted on the fork by the supply manager, which
  holds `MINT_ROLE`).
- **Pending [HUMAN]:** the real mainnet round trip (owner buys about USD 2 of one stock; approves a throwaway SpikeVault
  deploy and its two transactions). Plan F1 (escrow) stays; F2 is not needed unless the real run fails.
- **Risk kept:** the issuer admin can add an address to policy 5, so a vault could be blocked later (risk R1/R9).

## S2 — Bundler and paymaster for EntryPoint v0.8 on Base — PARTIAL (F1 confirmed in code)
- **Run:** read `packages/chain/src/relayer.ts`, `packages/chain/src/local.ts`, `contracts/src/dev/SponsorPaymaster.sol`,
  `PasskeyAccount.sol`; `cast code` at the canonical EntryPoint v0.8 `0x4337084D…F108` on both chains.
- **Result:** the relayer sends `EntryPoint.handleOps` itself (self-bundling) and the paymaster sponsors only operations
  whose `tx.origin` is that relayer, with onchain gas caps. **No third-party bundler or CDP paymaster is needed** (F1).
  EntryPoint v0.8 is deployed on Base mainnet and Base Sepolia (same bytecode prefix `0x6101606040…`). The passkey
  account verifies with OpenZeppelin `P256.verify` (5.6.1), which uses the RIP-7212 precompile at `0x…0100` and falls
  back to Solidity. Locally a passkey user op relays through EntryPoint (`packages/chain/test/chain.test.ts`).
- **Pending [HUMAN]:** one user op on Base Sepolia (factory + paymaster deploy, needs a funded Sepolia key).

## S3 — A test stock with 8 decimals and a settable multiplier — PARTIAL
- **Run:** B20 factory `0xB20f…0000` views on Base Sepolia: `isB20`, `getB20Address(ASSET, …)` both answer; the policy
  and activation registries are present (`0xef` marker). `forge test --network base --hardfork base:Denim` against a
  mainnet fork executes the B20 precompiles (`decimals`, `uiMultiplier`, `policyId`, `mint`, memo transfers).
- **Result:** the factory is live on Base Sepolia, so a real 8-decimal B20 Asset can be created there; and Foundry 1.9
  runs real B20 logic on a fork, so contract tests can use the real token, not only a mock.
- **Decision:** M03 still writes `MockB20` (02-TDD.md) for fast unit tests and invariants, and adds fork tests against
  the real precompile. **Pending [HUMAN]:** creating the Sepolia test stock (funded Sepolia key).

## S4 — Telegram claim buttons and WebApp page — DECIDED by S7: no Mini App
- Telegram's Bot Developer Terms require Mini Apps with crypto features, in the Mini App "or within its connected bot",
  to be "based exclusively on The Open Network (TON) blockchain" (https://telegram.org/tos/bot-developers, §7), while
  "Regular Telegram bots that do not have a Mini App component are exempt"
  (https://core.telegram.org/bots/blockchain-guidelines). Both read 2026-11-28.
- **Decision (fallback taken):** the Telegram bot is a **plain bot**: gift cards use URL buttons that open the
  Passround web claim page in the browser. No `web_app` buttons, no Mini App. The lifted Mini App code is removed in
  M06/M07. **Pending [HUMAN]:** test bot (BotFather) and a test group to prove the card and buttons on a phone.

## S5 — Builder Code suffix in user operations — PARTIAL
- **Run:** `packages/chain/test/builder-code.test.ts` on anvil: `ox/erc8021` `Attribution.toDataSuffix({ codes })`
  appended to a passkey user op's `callData`; the op executes (EntryPoint `UserOperationEvent.success = true`) and the
  code decodes back out of the mined `handleOps` input with `Attribution.fromData`. 2/2 pass.
- **Pending [HUMAN]:** register the Builder Code (dashboard.base.org) and send one Base Sepolia user op with it.

## S6 — Country signal source — DECIDED (owner): Cloudflare `CF-IPCountry`, `ALLOW_UNKNOWN_SIGNAL=false`
- Decision recorded in DECISIONS.md D-22. Proof that a request carries the header waits for the hosting setup (M05/M09).
- Options: (a) Cloudflare in front of the site, read `CF-IPCountry` (no extra account if the domain is on Cloudflare);
  (b) MaxMind GeoLite2 (free account). Either way only the ISO country code is stored, never the IP.
  Owner also decides `ALLOW_UNKNOWN_SIGNAL` (default false = a missing signal refuses the claim, slot stays open).

## S7 — Chat platform rules for bots moving tokenized stocks — DONE
| Platform | Verdict | Evidence (read 2026-11-28) | Decision |
|---|---|---|---|
| Telegram | YES as a plain bot; NO with a Mini App (TON-only rule) | quotes in S4; §5.2(h) also bars facilitating the sale of "regulated or questionable goods" — Passround sells nothing, but this is a judgment risk | keep, plain bot only |
| Discord | UNCLEAR | current Developer and Monetization Policy pages return HTTP 403 to automated reads; the 2022 Developer Policy in Discord's GitHub has no crypto clause | behind a feature flag; owner reads https://support-dev.discord.com/hc/articles/8563934450327 before enabling |
| Slack | NO for the Marketplace; unclear for private installs | Marketplace guidelines: unsuitable apps include ones that "enable financial transactions, including cryptocurrency transactions" (https://docs.slack.dev/slack-marketplace/slack-marketplace-app-guidelines-and-requirements/) | drop from v0.1 (also first on the cut list) |
| LINE | UNCLEAR, by region | Japan guideline lists financial-instruments business as needing care; Thailand and Taiwan guidelines have no securities clause (https://terms2.line.me/official_account_guideline_jp, `_th`, `_tw`) | behind a feature flag, never for Japan; first on the cut list |

## S8 — Multiplier and corporate actions — PARTIAL
- **Run:** `uiMultiplier()` onchain matches the API snapshot: NVDAc 1.000537939576369481, AAPLc 1.000500389301980219,
  TSLAc 1.0; SNDKc reads `uiMultiplier = multiplier = 8e18` with `effectiveAt = 1795150800` (a split already applied).
  `GET https://api.coinbase.com/v1/tokenized-stocks?page_size=5` works; **with a trailing slash it answers 404**.
- **Blocked:** `eth_getLogs` for `Announcement(address,string,string,string)` (topic `0xccebf821…13f7`) is refused by the
  public RPC (HTTP 429 even for 1,000 blocks), and Base Blockscout sits behind a bot check. **Pending [HUMAN]:** an RPC
  provider account (also needed by the keeper), then resolve one action with `/corporate-actions/{id}`.
- **Live run (2026-11-28, owner's RPC):** done. SNDKc has two `Announcement` events for one 8-for-1 split; the API
  record matches the onchain multiplier and `effectiveAt`. The API status is `CORPORATE_ACTION_STATUS_APPLIED`, which
  `fetchCorporateAction` does not accept yet (`INTEGRATION.md`, M02). Evidence: `PROVEN.md`.
