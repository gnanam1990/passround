# INTEGRATION.md — live runs deferred to the integration phase

The owner's plan (2026-11-28): finish the code for M01–M08 first, with all local, contract, invariant, integration and
fork tests green; then run everything that needs the owner or a live network here. **The integration phase starts by
7 Dec 2026** so that M09 (mainnet) and M10 (submission by 11 Dec, 12:00 UTC) have time.

Each item: what to do, the owner action, and how to verify. Tick an item only with evidence added to `PROVEN.md`.
Keys and addresses already made: Sepolia deployer `0x179bf809D16379BA3A6100C7936789f3310c953E`, mainnet spike
`0xD5fD89f11B45D313f5f81Bae72609B9b2BE61172` (keys only in the gitignored `.env`; DECISIONS.md D-23).

## Shared owner setup (do once, first)
- [x] **Fund the Sepolia deployer** with 0.002 ETH (measured budget, D-76; https://portal.cdp.coinbase.com/onchain-tools/faucet, Base Sepolia).
  Verify: `cast balance 0x179bf809D16379BA3A6100C7936789f3310c953E --rpc-url https://sepolia.base.org` > 0.
  Done 2026-11-28: the owner funded 0.1001 ETH; the run used about 0.00064 ETH (0.0995 left).
- [ ] **Fund the mainnet spike address** with about USD 1 of ETH on Base. Verify with `cast balance … --rpc-url https://mainnet.base.org`.
- [x] **RPC provider** (CDP or Alchemy, Base mainnet and Base Sepolia). Owner creates the account and puts the URLs in
  `.env` as `BASE_RPC_URL` and `BASE_SEPOLIA_RPC_URL`. Verify: `cast logs --from-block <latest-1000> --address <NVDAc>`
  returns without HTTP 429. Done 2026-11-28: both URLs answer the right chain id; 1,000 blocks of NVDAc logs, no 429
  (`PROVEN.md`, Integration read-only runs).
- [x] **Builder Code**: owner registers Passround at dashboard.base.org (Settings → Project Settings → Builder Code) and
  sets `BUILDER_CODE=bc_…` in `.env`.
  Done 2026-11-28: `BUILDER_CODE` is set; it decodes from the fund, claim and refund transactions.
- [x] **Telegram test bot**: owner creates it in BotFather, sets `TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_USERNAME` in
  `.env`, and makes a private test group with the bot in it.
  Done 2026-11-28: token and username in `.env` (getMe works); test group "arc team" with the bot.
- [ ] **Cloudflare** in front of the app's domain (S6 decision D-22), so requests carry `CF-IPCountry`.

## M01 — spikes (code-level evidence merged in PR #2; docs/SPIKES.md)
- [ ] **S1 on mainnet.** Owner buys about USD 2 of one stock (NVDAc suggested) and sends it to a test address they control.
  Steps: deploy the fork test's `SpikeVault` with the mainnet spike key (owner approves the deploy and both transactions);
  the holder approves the vault; the vault pulls 0.001 share (`transferFromWithMemo`) and pushes it back
  (`transferWithMemo`). Verify: both transactions succeed on BaseScan; the vault's balance returns to 0.
  If it fails: fallback F2 (claim first, send second) per `00-context/05-feasibility-and-gaps.md`; update PRD and README.
- [ ] **S2 on Base Sepolia.** Deploy the passkey factory and sponsor paymaster with the Sepolia deployer, fund the
  paymaster deposit, and relay one passkey user op through `EntryPoint.handleOps`. Verify: the `UserOperationEvent` has
  `success = true` and the paymaster paid (no ETH in the account).
- [x] **S3 on Base Sepolia.** Create an 8-decimal B20 Asset through the factory `0xB20f…0000` with the Sepolia deployer;
  set a UI multiplier. Verify: `decimals() = 8`, `uiMultiplier()` reads back, and `isB20` is true.
  Done 2026-11-28: PRTST `0xb20000000000000000000095149dE59BfCB3259E`: `decimals()` 8, `isB20` true, `uiMultiplier()` reads back 1.05e18 after `updateUIMultiplier`.
- [ ] **S4 on a phone.** With the test bot: post a gift card with URL buttons in the test group; tapping opens the web
  claim page in the browser (no Mini App, D-14). Verify on the owner's phone; screenshot in `PROVEN.md`.
- [ ] **S5 on Base Sepolia.** (Onchain half done 2026-11-28: the code decodes from three mined transactions; the
  dashboard attribution is for the owner to check.) One user op with the real Builder Code suffix in `callData`. Verify: the suffix decodes from
  the mined transaction, and the attribution shows on the Base dashboard.
- [ ] **S6.** With Cloudflare set up, one request to the app shows the country code from `CF-IPCountry`, and the server
  log has no IP address.
- [x] **S8 events.** With the RPC provider: read recent `Announcement` events on SNDKc (topic `0xccebf821…13f7`), resolve
  one with `GET /v1/tokenized-stocks/corporate-actions/{id}`, and check it matches the onchain multiplier.
  Done 2026-11-28: two events (the 8-for-1 split), the API record matches the chain. It found a bug, see M02.
- [ ] **S7 Discord.** Owner reads https://support-dev.discord.com/hc/articles/8563934450327 and the Monetization Policy in
  a browser and decides yes or no for the Discord adapter (D-15).

## M02 — stock units and eligibility
- [x] **Registry against the live API.** `Registry.load(fetch)` with the real `fetch` and the default base URL loads
  every page; NVDAc, TSLAc and AAPLc are found with 8 decimals. No owner action (read-only).
- [x] **Multiplier against the chain.** With the RPC provider: `readMultiplier` for NVDAc matches
  `cast call <NVDAc> "uiMultiplier()(uint256)"`.
- [x] **Fix the corporate action status (found by the S8 run).** The live API answers
  `status: "CORPORATE_ACTION_STATUS_APPLIED"`, but `fetchCorporateAction` in `packages/stocks/src/registry.ts` accepts
  only `ANNOUNCED` and `APPLIED`, so it throws on every real record. Code fix, test first (map the prefixed values);
  the keeper needs it before M09. Verify: the S8 run resolves the SNDKc action with no error.
  Done 2026-11-28 (D-75): the live SNDKc action resolves as `APPLIED`.

## M03 — PassroundVault
- [ ] **Mainnet owner address.** Owner chooses the vault owner for mainnet (a Safe multisig is recommended) and where the
  compliance signer key lives (server secret store). Verify: both addresses are in `deployments/base-mainnet.json` before
  the M09 deploy, and `owner()` and `currentSigner()` on BaseScan match.
- [x] **Fork test on the owner's RPC.** With the RPC provider: `BASE_FORK_RPC=$BASE_RPC_URL forge test --network base
  --hardfork base:Denim --match-contract PassroundVaultForkTest` passes (it already passes on the public RPC).
  Done 2026-11-28: 1/1 passed.
- The Base Sepolia deploy of the vault is part of M04 (it needs the funded Sepolia deployer from the shared setup).

## M04 — Base chain layer and Sepolia deployment
Code, scripts and local runs are merged; these steps put them on Base Sepolia. Order matters.
- [x] **Keys.** Make a relayer key and a compliance signer key for Sepolia (three different keys with the deployer).
  Put them in `.env` as `RELAYER_PRIVATE_KEY` and `COMPLIANCE_SIGNER_PRIVATE_KEY`; never commit or paste them.
  Done 2026-11-28: relayer `0x8Daef0Be7E1254e19F3882ebD674Ec28a6d7bF5E`, compliance signer `0x1B6b8f9Aa36B6467B3D5eF1bAF57a58027585fF3` (keys only in `.env`).
- [x] **Fund.** The deployer (shared setup) needs 0.002 Sepolia ETH (D-76); send 0.0003 to the relayer address.
  Done 2026-11-28: 0.0003 ETH to the relayer.
- [x] **Test stock (S3).** Create the 8-decimal B20 test asset through the factory with the deployer (it keeps the mint
  role). Verify: `cast call <stock> "decimals()(uint8)"` is 8.
  Command (ABI from docs.base.org IB20Factory and the Asset guide; simulated with `eth_call` on 28 Nov 2026,
  255,555 gas): `createB20(uint8,bytes32,bytes,bytes[])` on `0xB20f000000000000000000000000000000000000` with
  variant `0` (Asset), salt `cast keccak "passround-test-stock-v1"`, params
  `cast abi-encode "f((uint8,string,string,address,uint8))" "(1,Passround Test Stock,PRTST,<deployer>,8)"`, and
  init calls `grantRole(MINT_ROLE, <deployer>)` and `grantRole(OPERATOR_ROLE, <deployer>)` (OPERATOR sets the UI
  multiplier with `updateUIMultiplier(uint256,uint256)`). The simulated address is
  `0xb20000000000000000000095149dE59BfCB3259E`; the real send must return the same address.
  Done 2026-11-28: see S3 above.
- [x] **Deploy.** From `contracts/`: `STOCK_ADDRESS=<stock> VAULT_OWNER=<deployer> COMPLIANCE_SIGNER=<signer address>
  RELAYER_ADDRESS=<relayer address> PAYMASTER_DEPOSIT_WEI=300000000000000 forge script script/DeployBase.s.sol --rpc-url $BASE_SEPOLIA_RPC_URL --private-key
  $SEPOLIA_DEPLOYER_PRIVATE_KEY --broadcast`. Verify: `deployments/base-sepolia.json` exists and the README table gets the
  three addresses.
  Done 2026-11-28: `deployments/base-sepolia.json` written; addresses in the README.
- [x] **Builder Code (S5).** Owner registers the app on dashboard.base.org and puts the code in `.env` as `BUILDER_CODE`.
  Done 2026-11-28: set; see the gift run.
- [x] **Scripted gift run.** `pnpm exec tsx --env-file=.env packages/chain/scripts/sepolia-gift-run.ts` (about 65
  minutes; it waits for the gift to expire). Verify: `deployments/base-sepolia.gift-run.json` lists the mint, fund, claim
  and refund hashes; each opens on sepolia.basescan.org; `decodedBuilderCodes` shows the registered code three times.
  Copy the hashes into `PROVEN.md`.
  Done 2026-11-28: all four steps mined and the slot states check out; the expiry wait hit RPC and DNS errors twice, so the refund was sent by a resume step (D-78). Hashes in `PROVEN.md`.
- [ ] **Verify contracts.** With a BaseScan API key (owner account): `forge verify-contract` for the factory, paymaster and
  vault on Base Sepolia. Verify: the three pages show "Contract Source Code Verified".
- [x] **Sequencer endpoint.** `cast chain-id --rpc-url https://sepolia-sequencer.base.org` answers 84532 (D-37 assumes it).
  Run 2026-11-28: exit 1, HTTP 403 `rpc method is not allowed`. The sequencer endpoint refuses reads, so this check
  cannot pass as written. It is not a failure of D-37 (the endpoint is only for sending). Verify instead with the
  first Sepolia send (M04 gift run): a transaction sent there is mined on Base Sepolia (84532).
  Done 2026-11-28: `acceptOwnership` was sent only through `https://sepolia-sequencer.base.org` and mined on Base Sepolia (D-78).

## M05 — gift, claim and keeper services
- [x] **Accept the paymaster (D-44).** After the M04 deploy: `cast send <paymaster> "acceptOwnership()" --rpc-url
  $BASE_SEPOLIA_RPC_URL --private-key $RELAYER_PRIVATE_KEY`. Verify: `cast call <paymaster> "owner()(address)"` is the
  relayer address.
  Done 2026-11-28: `owner()` is the relayer.
- [ ] **Server env for gifts.** Set `GIFT_VAULT_ADDRESS`, `GIFT_ASSETS`, `GIFT_VAULT_START_BLOCK` (from
  `deployments/base-sepolia.json`), `COMPLIANCE_SIGNER_KEY_REF`, `IDENTITY_SALT` (32 random bytes), `GIFT_INTERNAL_TOKEN`,
  `PUBLIC_BASE_URL`, `COUNTRY_SIGNAL_SOURCE=cloudflare` and `EDGE_SHARED_SECRET`, plus a Cloudflare transform rule that
  adds `x-passround-edge: <EDGE_SHARED_SECRET>` to every request to the origin. Leave `CLAIM_VAULT_ADDRESS` and
  `BINDING_REGISTRY_ADDRESS` empty (gifts-only server, D-77) and set up the database once with
  `pnpm exec tsx --env-file=.env apps/api/scripts/setup-tenant.ts`. Verify: the server starts and
  `GET /v1/public/stats` answers with `ok: true`.
- [ ] **Tagged Sepolia run.** With the server on Base Sepolia and the M06 Telegram adapter: one gift drafted from chat,
  approved, claimed by a second account, one slot declined, one refunded after expiry. Verify: the five transaction
  hashes open on sepolia.basescan.org and are copied into `PROVEN.md`; `/v1/public/stats` counts them.

## M06 — Telegram
- [ ] **Bot (owner, BotFather).** Create the bot, set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME` and the webhook secret
  in the host env, and register the webhook.
- [ ] **Scripted group run on Base Sepolia.** In a test group: a 3-slot group gift, 2 claims from two accounts, 1
  "Send it back", 1 expiry refund. Verify: the card ends at "All slots are taken or returned", the sender gets two DMs,
  and the hashes go into `PROVEN.md`. Screenshots without personal data go in `docs/evidence-public/`.

## M07 — Web gift pages
- [ ] **Lighthouse (owner, real host).** Run Lighthouse mobile on `/` and on a live `/g/<code>` page; both need
  performance ≥ 85. Record the numbers in `PROVEN.md`.
- [ ] **Real passkey on a phone.** Open an approval link and a claim link from Telegram on an Android and an iPhone,
  approve with the device passkey, and check the transaction on Base Sepolia. The passkey prompt is the owner's to
  complete.
- [ ] **Edge country header.** Put the API behind Cloudflare with the `x-passround-edge` secret so `CF-IPCountry`
  counts as a signal; without it every claim answers RETRY `SIGNAL_UNKNOWN` by design.

## M07b — Account pages
- [ ] **Passkey setup on real phones.** From the test bot, send `/setup`, open the link on an Android and an iPhone,
  create the passkey, then sign in on `/me` and check the address and QR. The passkey prompts are the owner's.
- [ ] **Lost passkey support.** Decide how a user who lost their passkey gets relinked (today: an operator deletes the
  `gift_accounts` row after checking the chat account, then the user runs `/setup` again; linking the new passkey
  ends every old web session of that user).

## M08 — Discord and LINE
- [ ] **Discord (owner).** Read Discord's developer policy (S7) and decide. If yes: create the application and bot,
  set `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN` and `GIFTS_DISCORD_ENABLED=true`, set the interactions URL to
  `https://<host>/v1/channels/discord/interactions`, and register the slash commands `/give` (options `shares`,
  `stock`, `to` with choices channel or link, `person` as a user, `slots`, `message`, `expires_days`), `/claim`
  (`code`) and `/setup`. Then run one gift and claim on Base Sepolia and put the hashes in `PROVEN.md`.
- [ ] **LINE (owner).** Not for Japan. Create a Messaging API channel, set `LINE_CHANNEL_SECRET`,
  `LINE_CHANNEL_ACCESS_TOKEN` and `GIFTS_LINE_ENABLED=true`, and set the webhook to
  `https://<host>/v1/channels/line/webhook`. Then run one gift and claim on Base Sepolia and record the hashes.
- [x] **Slack.** Not built (S7: Slack Marketplace guidelines bar apps that enable financial transactions).
