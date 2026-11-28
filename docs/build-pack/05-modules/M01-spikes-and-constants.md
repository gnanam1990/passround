# M01 — Spikes S1–S8 and constants

**Goal:** prove or disprove the risky assumptions before building on them; write constants and decisions.

**Read first:** `00-context/05-feasibility-and-gaps.md`, `00-context/02-sponsor-docs-digest.md`.

Write `docs/SPIKES.md` with, for each spike: question, what was run, result, evidence (tx hash, output), decision.

| Spike | Do | Pass | If it fails |
|---|---|---|---|
| S1 | Read `policyExists` / transfer and executor policy ids on 3 live stock tokens (`eth_call`). [HUMAN] owner buys about USD 2 of one stock into a test EOA. Deploy a throwaway `SpikeVault` (pull, hold, push) on mainnet [HUMAN approve deploy]. Pull 0.001 share, push back. | Both transfers succeed | Fallback F2 (claim first, send second); update PRD and README |
| S2 | Read Tyzer `packages/chain/src/relayer.ts` and `reconciliation/src/submitter.ts`: does it call `EntryPoint.handleOps` itself? On Base Sepolia deploy factory + paymaster, send one passkey user op through that path. | User op mined on Base Sepolia, paymaster paid | F2 Coinbase Smart Wallet + CDP Paymaster (v0.6); F3 relayer-paid EIP-712 |
| S3 | Try the B20 token factory on Base Sepolia (address from docs/API if listed for 84532 ⚠). Else write `MockB20.sol`. Check whether Foundry 1.9 `base:Denim` fork runs B20 precompiles. | A test stock with 8 decimals and a settable multiplier exists for tests | MockB20 only, documented |
| S4 | Telegram test group: bot posts a card with inline buttons; button opens the WebApp claim page with signed `initData`. | Works on phone | Plain link to web claim page |
| S5 | One Sepolia user op with the Builder Code suffix in `callData`; decode it from the mined tx. | Suffix present | Suffix only on relayer txs |
| S6 | Choose the country signal source; prove it returns a country code without storing the IP. [HUMAN] for any account. | Country code in a test request | `ALLOW_UNKNOWN_SIGNAL` decision by owner; README says the signal is missing |
| S7 | Read developer and commerce policies of Telegram, Discord, Slack, LINE for bots moving tokenized stocks or securities. Quote and link. | A yes/no/unclear per platform | Drop "no" platforms; "unclear" platforms behind a feature flag |
| S8 | Read `uiMultiplier()` and recent `Announcement` events for 3 tokens; resolve one with `/corporate-actions/{id}`. | Data matches docs | Notices off (cut list) |

**Constants** `packages/stocks/src/constants.ts`: chain ids, decimals 8, WAD, slot limits (1..50), windows (min 1 h, max 30 d), message length 140, ticket life 600 s, default excluded countries, API base URL. `contracts/src/PassroundTypes.sol` mirrors the numeric ones.

**Definition of Done**
- [ ] `docs/SPIKES.md` complete with evidence for all 8.
- [ ] Every ⚠ in the digest resolved or listed as still open in `DECISIONS.md`.
- [ ] Constants files and a test that TS and Solidity constants match.
- [ ] PRD/README updated if any fallback was taken.

Commit: `docs: M01 spikes and constants`. Post: what S1 and S2 proved, with tx links.
