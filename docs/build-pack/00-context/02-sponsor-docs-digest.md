# Sponsor docs digest — Base, B20 stocks, Coinbase Developer Platform

Read on 27–28 Nov 2026 from https://docs.base.org/llms.txt, https://docs.base.org/llms-full.txt, the live Tokenized Stocks API and docs.cdp.coinbase.com. "⚠" means not verified in a primary source or not run; each has a spike in M01.

## 1. Networks
| | Base Mainnet | Base Sepolia |
|---|---|---|
| Chain ID | 8453 | 84532 |
| RPC (reads) | `https://mainnet.base.org` | `https://sepolia.base.org` |
| Transaction submission | `https://mainnet-sequencer.base.org` | `https://sepolia-sequencer.base.org` |
| Explorer | https://basescan.org | https://sepolia.basescan.org |
| Gas token | ETH | ETH |

- Public RPC is free, rate limited and best effort, HTTP only. Since 8 Oct 2026 mainnet serves no `debug`, `trace` or `txpool` and has a lower read limit. Use a dedicated provider for the keeper (Builder Stack: CDP, Alchemy, QuickNode, Validation Cloud). Source: https://docs.base.org/get-started/connect-to-base
- Vibenet, an experimental preview network: chain 84538453, `https://rpc.vibes.base.org` ⚠ (from research summary). Source: https://docs.base.org/build-on-base/test-on-vibenet
- Faucet: https://portal.cdp.coinbase.com/onchain-tools/faucet (up to 0.1 ETH per 24 h, plus USDC).

## 2. Denim upgrade (live on mainnet since 5 Nov 2026)
- Five canonical blocks per second (200 ms). `block.number` moves ten times faster than before; `block.timestamp` still moves in whole seconds. **Use `block.timestamp` for every expiry, unlock and timelock.** Source: https://docs.base.org/upgrades/denim/200ms-blocks
- Flashblocks are retired; their WebSocket endpoints closed on 19 Nov 2026. `"pending"` reads resolve to latest. Use `eth_subscribe("newHeads")` or `("logs")` on a provider. Source: https://docs.base.org/upgrades/denim/migrate-from-flashblocks
- BaseTime predeploy `0x4200000000000000000000000000000000000030` gives milliseconds (not needed by Passround).
- P256VERIFY (RIP-7212) precompile at `0x0000000000000000000000000000000000000100`, 6,900 gas. Tyzer's passkey account uses OpenZeppelin `WebAuthn`; check it uses this precompile on Base (S2).
- Everest (planned, no date): native Base Transactions (EIP-8430) with batching and sponsorship. Not available for this build.

## 3. Tokenized stocks (B20)
Source pages: https://docs.base.org/build-on-base/integrate-defi/list-tokenized-stocks, https://docs.base.org/specifications/b20/index, https://docs.base.org/specifications/b20/concepts/multipliers, https://docs.base.org/specifications/b20/concepts/roles-and-pause
- Each Coinbase tokenized stock is a B20 token: a native precompile with its own address and no bytecode on BaseScan. Addresses start with `0xb2…`. Example TSLAc `0xb2000000000000000000001e800a7f5189430cD0`.
- **Decimals: 8** for every live record (API, 28 Nov) and `decimals()` onchain.
- **Multiplier:** `balanceOf`, transfer amounts, `totalSupply` and allowances stay in raw units. Splits and reinvested cash dividends change only `multiplier()` / `uiMultiplier()` (WAD, 1e18). `balanceOfUI = balanceOf × uiMultiplier / 1e18`. Scheduled multiplier updates flip at `effectiveAt` with no event. **Escrow raw units; convert only for display.**
- Examples of non-1 multipliers on 28 Nov: SNDKc 8, PMc 1.5588, GOOGLc 1.000377.
- "One B20 token does not permanently equal one share." `nav_price` is not an execution price.
- **Holding:** "Holding and trading on the secondary market is permissionless. KYC only happens during mint and redeem flows taken by Authorized Participants (APs)." No sentence names smart contracts as holders. ⚠ S1.
- **Policies:** "Onchain policies can block specific addresses, such as sanctioned addresses; a blocked transfer reverts." `isAuthorized(policyId, account)` never reverts; check `policyExists(policyId)` first. `approve()` is not policy gated.
- **TRANSFER_EXECUTOR_POLICY (Denim):** checked on `msg.sender` for every transfer path. The vault is the executor for `transferFrom` (funding) and `transfer` (claim, refund). If the token sets this policy and the vault is not allowed, the vault cannot work. ⚠ S1 reads the policy ids set on live stock tokens. Source: https://docs.base.org/base-chain/specs/reference/b20/changelog/03-denim-b20-transfer-executor-enforcement
- **Pauses:** per feature `TRANSFER`, `MINT`, `BURN`, `SEIZE`; revert `ContractPaused(feature)`; read `isPaused` / `pausedFeatures()`. The issuer can also `seizeWithMemo`. No live token showed `paused_features` on 28 Nov.
- Transfers to the token's own address revert `InvalidReceiver` (Denim).
- `transferWithMemo` / `transferFromWithMemo` attach a `bytes32` and emit `Memo`. Passround uses the gift id as the memo.
- `permit` (ERC-2612) exists but accepts **ECDSA only, no ERC-1271**, so passkey smart accounts cannot use it. Batch `approve` + `fund` in one user operation. No ERC-3009.
- No per-asset bytecode; B20 shipped in the Beryl upgrade, audited by Base and Spearbit.

## 4. Tokenized Stocks API (read-only, no key)
Base URL `https://api.coinbase.com/v1/tokenized-stocks`. Source: https://docs.base.org/sdks/tokenized-stocks/overview
| Method | Path | Use in Passround |
|---|---|---|
| GET | `/` | stock list (symbol, name, address, decimals, ISIN, multiplier, icon, supply, paused features, NAV). Paginated: `page_token`, `page_size` (default 100, max 500) |
| GET | `/chains` | protocol addresses for chain 8453 only: policy registry `0x8453000000000000000000000000000000000002`, token supply manager `0xD1Ca4dAcdf3231011D175351f1f02D15C7c5664C`, token factory `0x4bA3E29E254F25E94E61C4c9d67b37027331534D` |
| GET | `/nav-feeds` | Chainlink feed addresses (8 decimals, 24/5, frozen off-hours). Display only |
| GET | `/metadata/{ticker}`, `/images/{symbol}` | name, icon |
| GET | `/corporate-actions/{id}` | details of an action; id = UUID at the end of the `uri` in the token's onchain `Announcement` event. Status `ANNOUNCED` or `APPLIED` |
- 28 Nov: 435 records, 138 with positive supply. Snapshot in `08-reference/stocks.snapshot.json`.
- "Test and not-live tokens are never returned." **There are no Coinbase stock tokens on Base Sepolia.** For tests: create an 8-decimal B20 Asset with the factory on Base Sepolia or Vibenet ⚠ (S3), or use `MockB20` plus a Foundry `base:Denim` mainnet fork ⚠.
- The API gives no wallet positions. Read balances onchain.

## 5. Eligibility statements
- "Coinbase tokenized stocks are available only to persons in eligible jurisdictions outside of the United States… Integrators are responsible for applying applicable restrictions." (Tokenized Stocks API overview)
- Quest: projects enabling trading for US users are not eligible.
- Docs list no other excluded places. Passround's default exclusion list is US plus comprehensively sanctioned countries (CU, IR, KP, SY) ⚠; sanctioned regions (Crimea, so-called DNR and LNR) cannot be expressed as one ISO code — the owner decides how to handle them. Bankr also excludes the UK; Coinbase docs do not. Owner decision, recorded in `DECISIONS.md`.

## 6. Builder Codes
Source: https://docs.base.org/specifications/builder-codes/overview and `for-agent-developers`
- An app registers its code on https://dashboard.base.org (Settings → Project Settings → Builder Code) [HUMAN]. An agent wallet can also get one from `POST https://api.base.dev/v1/agents/builder-codes` with `{"walletAddress":"0x…"}`.
- The code is appended as an ERC-8021 data suffix: `Attribution.toDataSuffix({ codes: ["bc_…"] })` from `ox/erc8021`. viem 2.45 or later supports `dataSuffix` on the wallet client.
- For ERC-4337, append the suffix to the user operation's `callData`, not to the outer bundle transaction. ⚠ S5 checks that attribution shows on the dashboard.
- Onchain minting of codes is paused; it is attribution only.

## 7. Gas sponsorship and accounts
Source: https://docs.cdp.coinbase.com/paymaster/introduction/welcome
- CDP Paymaster + bundler endpoint: `https://api.developer.coinbase.com/rpc/v1/base/<client-key>` (and `base-sepolia`). ERC-7677. Policy: allowlisted contracts and methods, per-operation, per-address and global USD limits. Cost: gas × ETH price × 1.07, billed monthly; credits up to USD 15,000 by application.
- ⚠ The docs list **EntryPoint v0.6** (`0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789`) only. Tyzer's passkey account targets **v0.8**. S2 decides the path.
- `@base-org/account` (now documented as the Coinbase Wallet SDK) offers passkey smart accounts in a web popup. Base Account SDK docs moved to CDP.
- OnchainKit is retired (archived). MiniKit and mini apps are sunset; Base App is now Coinbase Wallet. Do not use them.

## 8. Commerce Payments Protocol — not used
https://github.com/base/commerce-payments (AuthCaptureEscrow `0xf96815976523E00e65Be8f34cA5e64b4f41EB19c`). Any token works mechanically, but the receiver is fixed at authorization and only the operator can capture. A claim-later gift to someone without an address does not fit. Passround keeps its own small vault and borrows the patterns (timestamp expiry, payer reclaim, one hash per payment).

## 9. Docs for AI assistants
- Docs MCP: `https://docs.base.org/mcp` (`claude mcp add --transport http base-docs https://docs.base.org/mcp`).
- Any page as Markdown: add `.md` to the URL.
- Skills: `npx skills add base/skills`.
