# Passround

Gift a tokenized stock to anyone in your chat. They claim it with a passkey if they are eligible, on the day you
choose, and anything not claimed comes back to you. Built on Base for the Base Stocks Maxxing Season
(track: Meme and Community Economies).

> **Not available in the United States.** Coinbase tokenized stocks are only for persons in eligible jurisdictions
> outside the US. Passround refuses US senders and receivers.

> **Risk notice.** A tokenized stock gives economic exposure to a share; it is not the share itself and gives no
> voting rights. Its value can go down. Nothing here is investment advice. The contracts are unaudited.

**Status: M01 (spikes and constants).** Nothing is live yet. The build plan is in `docs/build-pack/`; spike results
are in `docs/SPIKES.md`.

**Chat apps.** Telegram (a plain bot: the claim opens the Passround web page, because Telegram only allows TON in Mini
Apps with crypto) and the web. Discord and LINE stay off until their platform rules are confirmed. No Slack.

## What is live
_Nothing yet. The Base Sepolia deploy and the scripted gift run are ready to run (M04, `INTEGRATION.md`); their
addresses and transaction links go here, then mainnet in M09._

## What is mocked
- Tests use `DevToken` (a local 8-decimal ERC-20 with B20 memo transfers) and `MockB20` (multiplier, transfer policy,
  pause). The opt-in fork tests run the vault against the live NVDAc token on a Base mainnet fork (a simulation).
- The web end-to-end tests run against a mocked API.

## Owner permissions
From `contracts/src/PassroundVault.sol` (details in `OWNER-PERMISSIONS.md`):

| Action | Function | Delay |
|---|---|---|
| Enable a new asset or raise any cap | `queueAssetConfig`, then anyone calls `executeAssetConfig` | **2 days** after queueing |
| Drop a queued change | `cancelAssetConfig` | immediate |
| Disable an asset (no new gifts) or lower a cap | `setAssetConfig` (refuses anything that is not a tightening; drops a queued change) | immediate |
| Pause / unpause new gifts | `setFundingPaused` | immediate |
| Set a new compliance signer | `proposeSigner` | active **2 days** later |
| Withdraw a proposed signer before it is active | `cancelPendingSigner` | immediate |
| Revoke the active signer (claims and verdict refunds stop; expiry refunds and cancels continue) | `revokeSigner` | immediate |
| Transfer ownership | `transferOwnership` + `acceptOwnership` (`Ownable2Step`) | two steps |
| Renounce ownership | `renounceOwnership` | always reverts |

The owner has no function that moves gift funds, blocks expiry refunds or cancels, or changes a gift's terms.
There is no fee, no upgrade and no admin rescue. A test lists every external function of the vault and fails if a new
one appears without being classified (`contracts/test/vault/PassroundVault.owner.t.sol`).

## Trust assumptions
- Eligibility is a self-declaration plus a country signal and the token's own transfer policy. It is **not** KYC.
- The contracts are unaudited.
- The passkey account is the owner's own ERC-4337 implementation (lifted from Tyzer, where it is a testnet stand-in).

## Pre-existing code vs built during the quest
Passround started on 28 Nov 2026 from a trimmed copy of the owner's own product **Tyzer** (chat payments with
passkeys, claim and refund). Every lifted path, the source commit and every change are listed in `LIFTED.md`.
Everything else (stock units, eligibility, the gift vault, slots, unlock dates, the Base wiring, the gift UI) is
built during the quest, one pull request per module.

## Where the stats numbers come from
_Filled in with the stats page (M05/M09); every number links to chain evidence._

## Develop
```
pnpm install
pnpm bootstrap        # installs the pinned Foundry v1.9.0 into .tools/
pnpm lint && pnpm typecheck && pnpm test && pnpm check:lift
pnpm test:contracts   # forge test
pnpm test:web         # Playwright, desktop and phone width
```
Node 22, pnpm 10, Foundry 1.9. `docs/build-pack/CLAUDE.md` (copied to `CLAUDE.md`) has the working rules.

## Licence
MIT. See `LICENSE` and `DECISIONS.md` D-01 for the ERC-4337 dependency note.
