# Feasibility and gaps

## How this was checked
Research on 27–28 Nov 2026 by reading primary docs (docs.base.org, docs.cdp.coinbase.com, base.org quest pages), calling the read-only Tokenized Stocks API, reading X posts in a logged-in browser and surveying Tyzer's code read-only. **Nothing was run onchain, no Tyzer test was run, and no chat platform policy was read.**

## Verified facts (with source)
| Fact | Source |
|---|---|
| Stock tokens are B20, 8 decimals, raw balances unchanged by splits and dividends (multiplier only) | docs.base.org B20 multipliers; API; `eth_call` on RKTc |
| Secondary holding is permissionless; KYC only at mint and redeem | docs.base.org list-tokenized-stocks |
| Policies can block addresses; executor policy applies to `msg.sender` on every transfer path | B20 Denim changelog |
| `permit` is ECDSA only; no ERC-1271 | Beryl B20 page |
| No Coinbase stock tokens on Base Sepolia | API docs ("test and not-live tokens are never returned"); RKTc reverts on Sepolia |
| 200 ms blocks; `block.timestamp` safe, `block.number` not | Denim pages |
| Tyzer's ClaimVault measures expiry with `block.timestamp`, supports one ERC-20 per vault, checks exact balance deltas, has no fee and no admin withdrawal; refund is sender-only after expiry | Tyzer source survey |
| Tyzer's passkey account is ERC-4337 v0.8 with OpenZeppelin WebAuthn | Tyzer source survey |
| CDP Paymaster docs list EntryPoint v0.6 | CDP paymaster docs |
| Quest allows extending an existing product and testnet entries | quest rules §5–6 |

## Gaps → resolution
| Gap | Resolution |
|---|---|
| Can the vault hold real stock tokens? (executor or holder policy) | **S1** day 1: read policy ids on 3 live tokens; owner buys about USD 2 of one stock [HUMAN]; fund → claim → refund through a throwaway test vault on mainnet |
| Bundler for EntryPoint v0.8 on Base | **S2**: check whether Tyzer's `relayer.ts`/`submitter.ts` call `EntryPoint.handleOps` directly (self-bundling); else test a public v0.8 bundler on Base Sepolia |
| No test stock tokens | **S3**: deploy an 8-decimal B20 Asset on Base Sepolia through the factory if available there; else `MockB20.sol` with multiplier and policy hooks for unit tests, plus a mainnet fork test |
| Telegram group bot with slot buttons and claim page | **S4**: Tyzer already handles groups; prove inline buttons and the WebApp claim page on a test group |
| Builder Code inside user operations | **S5**: one Sepolia user op with the suffix; decode the suffix from `callData`; mainnet attribution visible on dashboard after M09 |
| Country signal at claim | **S6**: pick the source (hosting edge header such as `CF-IPCountry` if the site sits behind Cloudflare, or a geo-IP database) [HUMAN for any account]; never store the IP |
| Chat platform rules for securities-like assets | **S7**: read Telegram, Discord, Slack and LINE developer and commerce policies; record a yes/no/unclear per platform in `DECISIONS.md` |
| Corporate actions during escrow | **S8**: read `multiplier()` and the `Announcement` event on a live token; confirm the API's corporate-action lookup |
| CI blocked by billing | Owner fixes billing; until then local evidence in `PROVEN.md` |

## Fallback ladders
**S1 — vault cannot hold or move stock tokens**
- F1 (plan): vault escrow as designed.
- F2: "claim first, send second". No escrow. The receiver claims (passkey account + eligibility) first; then the sender's account sends directly to the now-known address with one more passkey approval. Unlock date becomes a reminder, not a lock. Refunds are not needed because nothing moves until the receiver is eligible.
- F3: escrow on Base Sepolia with a self-made B20 Asset, labelled testnet, and F2 on mainnet.

**S2 — no v0.8 bundler and paymaster**
- F1: self-bundling relayer (Tyzer pattern) calling `handleOps` with Tyzer's `SponsorPaymaster`.
- F2: Coinbase Smart Wallet through `@base-org/account` (v0.6) with the CDP Paymaster; rewrite only the account layer.
- F3: relayer-paid plain transactions with EIP-712 signatures checked by the vault (passkey signs; relayer submits).

**S7 — a platform forbids the bot**
- Drop that platform from v0.1 (cut list). Telegram plus web is the minimum product.

## Honesty
The pack's facts come from docs and code reading. The first real proof is M01. If S1 fails, the headline changes from "escrowed stock gifts" to "eligible-first stock gifts" (F2), and the README must say so.
