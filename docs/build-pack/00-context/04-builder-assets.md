# Builder assets — what to reuse

## Tyzer (`gnanam1990/arcrelay`, private, read-only source)
Surveyed read-only on 28 Nov 2026 (shallow clone, tests not run). Full lists in `08-reference/lift-manifest.json`.

| Passround module | Tyzer source | What to keep | What to change |
|---|---|---|---|
| M03 vault | `contracts/src/ClaimVault.sol` (499 lines) + `ClaimVaultV3.sol` (timelocked channel allowlist), `ArcRelayTypes.sol` | intent states, `block.timestamp` expiries, exact-balance-delta pull/push, caps, channel codes, timelock | one asset → per-asset allowlist; slots; `notBefore`; claim ticket; verdict refund; permissionless refund after expiry; per-sender caps; rename EIP-712 domain |
| M03 binding | `contracts/src/RecipientBindingRegistry.sol` (283) | commitment-to-wallet binding | review only; may not be needed if tickets bind identity |
| M04 accounts | `contracts/src/dev/PasskeyAccount.sol`, `PasskeyAccountFactory.sol`, `SponsorPaymaster.sol`; `packages/chain/src/{userop,webauthn,relayer,reader,gas}.ts` | ERC-4337 v0.8 passkey account, CREATE2 factory, allowlisted paymaster with gas caps | Base chain config; ETH gas; S2 decides bundler; the account is labelled a testnet stand-in in Tyzer — say so in README |
| M05 server | `packages/domain`, `packages/policy`, `packages/reconciliation`, `apps/api/src/{main,config,runtime,server,workers,controlplane,action-routes,jobs,handoff,sender-lease,client-limit,network,vault-channels}.ts` | intent state machine, approval and policy, outbox, reconciler, submitter, Fastify app | remove USDC assumptions (6 decimals, "USDC" labels, the 6-decimal startup preflight in `runtime.ts`, gas-in-USDC in `packages/policy/src/approval.ts`); trim imports of removed features |
| M06 Telegram | `apps/telegram/src/{adapter,commands,auth,botapi,render}.ts` | group handling, commands, Telegram WebApp auth | `/give`, `/holdings`, `/gifts`; stock amounts; group slot buttons |
| M07 web | `apps/api/src/pages.ts`, `apps/api/src/web/miniapp.js`, `apps/web/src/{App,Welcome,SendSheet,Sheet,Activity,lib,theme}.tsx/ts`, `styles.css` | passkey sign-in, approval page, claim/refund pages, CSP nonce | Base theme; share display; eligibility step; unlock and slot states |
| M08 channels | Tyzer's live channel adapters under `apps/api/src/channels/` (Discord, Slack, LINE, web) | adapter pattern | stock commands; S7 platform checks. Meta channels are not in v0.1 |

Tyzer's `/split` only writes pay-link text; it creates no payment. Group slots are new work.

## Other owner repos (patterns only, no copying unless licensed)
- `rungs` (public): owner-only cap raises behind a 2-day timelock, immediate lowering; honest README with owner permissions. Pattern only.
- `snapfall` (MIT): verified-contract README and evidence style.
- `web-app-shipping` skill (copy in `08-reference/skills/`): phone-width layout, passkey UX, CSP-nonce pages, Playwright patterns, checking the live site.

## Licences
- Tyzer has no LICENSE file and its Solidity files say `UNLICENSED`. The owner must choose a licence for Passround in M00 [HUMAN].
- ⚠ Tyzer's account and paymaster inherit from `@account-abstraction/contracts` 0.8.0, reported as GPL-3.0. Check the package's own licence in M00; it may decide the repo licence for `contracts/`.
- OpenZeppelin (MIT), forge-std (MIT/Apache-2.0), viem, Fastify, React (MIT), lucide-react (ISC).
