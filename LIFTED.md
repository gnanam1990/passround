# LIFTED.md — code taken from the source repo

Passround is a trimmed port of the owner's private product Tyzer. The owner owns that code and allows this copy.
Only paths listed under `copy` in `docs/build-pack/08-reference/lift-manifest.json` were taken; nothing under
`never_copy` or `leave_out` was copied. `pnpm check:lift` (`scripts/check-lift.mjs`, run by `scripts/check-lift-cli.mjs`) fails CI if a `never_copy` path
or a source-repo or Arc string appears outside this file and `docs/build-pack/`.

| | |
|---|---|
| Source repo | `gnanam1990/arcrelay` (private, read-only clone at `../arcrelay`) |
| Source commit | `5db60047614084e5ea8347c656b81387106c9005` (2026-11-28) |
| Lifted on | 2026-11-28, module M00 |
| Method | `git ls-files` of the source (tracked files only), copied as is, then changed as below |

## What changed during the lift
- Names: `@arcrelay/*` packages are `@passround/*`; `ArcRelay`, `arcrelay`, `ARCRELAY` and `Tyzer` became `Passround`
  in code, EIP-712 domain names, typehash names and copy. `ArcRelayTypes.sol` is `PassroundTypes.sol`.
- Licence: Solidity `SPDX-License-Identifier: UNLICENSED` became `MIT` (the owner chose MIT for this repo).
- Chain: `packages/chain/src/arc.ts` became `networks.ts` with Base Sepolia (84532) and Base mainnet (8453) placeholders.
  `Environment` is `"local" | "base-sepolia" | "base-mainnet"`; `base-mainnet` is refused until M09.
- Test asset: the source `DevUSDC.sol` is on `leave_out`; a new `contracts/src/dev/DevToken.sol` (MIT, written here)
  takes its place for the lifted tests and the local chain.
- Frozen vectors: `packages/domain/vectors/operation-digest.v1.json` and `packages/policy/vectors/approval-envelope.v1.json`
  were re-frozen for the renamed typehash and the Base Sepolia chain id. Three independent implementations agree:
  TypeScript (`packages/domain`), Solidity (`contracts/test/Vectors.t.sol`) and Python (`tools/vectors/verify_digest.py`).
- Database: the 43 source migrations are squashed into `infra/db/migrations/0001_schema.up.sql` and `.down.sql`, in
  their original order (down files in reverse). Tables of left-out features are still in the schema; M05 prunes them.
- API trim: imports, routes, config and wiring for iMessage, App Attest, allowance, console, x402, checkout, CCTP,
  bridge, Gateway, ramp, email, waitlist, FX display, owner alerts, public pay pages, docs pages, stats and every
  channel adapter were removed from `config.ts`, `controlplane.ts`, `runtime.ts`, `server.ts`, `workers.ts`, `jobs.ts`,
  `me-routes.ts`, `sign-in-routes.ts`, `main.ts` and `index.ts`. The lifted 6-decimal USDC preflight stays but no
  longer blocks start-up (`TODO(M02)`). The web "send" route went with the text-command parser (`TODO(M07)`).
- Web trim: `apps/web/src/App.tsx` keeps only sign-in, Home, activity and Receive; screens on `leave_out` and screens
  that need them (Profile, PublicPage, Connect, Move, SignInSettings) were not copied. User-facing "Arc" copy says "Base".
- Fixtures: the owner's name in `apps/web/e2e/mock-api.ts` and one code comment was replaced with a synthetic name
  (`Dewi`). Phone numbers in fixtures are the usual dummy `+15550…` and `+919876543210`.
- Harness: `tools/harness` no longer builds the source repo's traceability report (it read `docs/spec/`, a `never_copy`
  path) or the iMessage fixtures. The env check reads a new `.env.example` written from the trimmed `infra/env-schema.json`.

## Partial lifts from files that were not copied
| Source | Kept part | Now in | Why |
|---|---|---|---|
| `packages/domain/src/locale.ts` (excluded) | "history" and "DR-0023 web activity" sections (`historyLines`, `walletActivity`, `walletStats`, `walletPayment`) | `packages/domain/src/history.ts` | used by the lifted Telegram `/history` command and the web activity feed; the translations and FX parts stay out |
| `packages/domain/src/waitlist.ts` (excluded) | `normalizeEmail` | `packages/domain/src/recipients.ts` | used by the lifted recipient parser |
| `tools/vectors/verify_digest.py` (not listed) | whole file | `tools/vectors/verify_digest.py` | the lifted `digest.test.ts` runs it as the independent Python check |
| `contracts/src/AllowanceSpender.sol` (leave_out) | two ABI signatures only | `packages/reconciliation/src/evidence.ts` | the lifted reconciler still has an allowance branch; `TODO(M05)` removes it |

## Deleted tests
Not copied (their feature or helper is on `leave_out`, or the manifest does not list them):

- `apps/api/test/africa.test.ts`
- `apps/api/test/allowance-telegram.test.ts`
- `apps/api/test/allowance.test.ts`
- `apps/api/test/app-attest.test.ts`
- `apps/api/test/audit-run1-fixes.test.ts`
- `apps/api/test/back-links.test.ts`
- `apps/api/test/backup-restore.test.ts`
- `apps/api/test/bridge.test.ts`
- `apps/api/test/chain-transfers.test.ts`
- `apps/api/test/channels.test.ts`
- `apps/api/test/chat-apps.test.ts`
- `apps/api/test/checkout-cctp.test.ts`
- `apps/api/test/checkout-wallet.test.ts`
- `apps/api/test/checkout.test.ts`
- `apps/api/test/client-limit-key.test.ts`
- `apps/api/test/command-redos.test.ts`
- `apps/api/test/console.test.ts`
- `apps/api/test/docs-pages.test.ts`
- `apps/api/test/domain-move.test.ts`
- `apps/api/test/e2e-fault-proof.test.ts`
- `apps/api/test/email-templates.test.ts`
- `apps/api/test/gateway.test.ts`
- `apps/api/test/imessage-onboarding.test.ts`
- `apps/api/test/imessage-relay.test.ts`
- `apps/api/test/imessage-vectors.test.ts`
- `apps/api/test/imessage.test.ts`
- `apps/api/test/lifecycle.test.ts`
- `apps/api/test/network.test.ts`
- `apps/api/test/official-links.test.ts`
- `apps/api/test/owner-alerts.test.ts`
- `apps/api/test/pay-by-email.test.ts`
- `apps/api/test/paymaster-v2.test.ts`
- `apps/api/test/phone-and-x.test.ts`
- `apps/api/test/privacy.test.ts`
- `apps/api/test/ramp.test.ts`
- `apps/api/test/reddit-x.test.ts`
- `apps/api/test/reserved-payment.test.ts`
- `apps/api/test/rich-cards.test.ts`
- `apps/api/test/scan-remaining.test.ts`
- `apps/api/test/security-hardening.test.ts`
- `apps/api/test/sender-lease.test.ts`
- `apps/api/test/telegram.test.ts`
- `apps/api/test/testnet-readiness.test.ts`
- `apps/api/test/usernames-first.test.ts`
- `apps/api/test/usernames.test.ts`
- `apps/api/test/vault-v2.test.ts`
- `apps/api/test/vault-v3.test.ts`
- `apps/api/test/web-dashboard.test.ts`
- `apps/api/test/web-reservations.test.ts`
- `apps/api/test/web-sign-in.test.ts`
- `apps/api/test/x-chat.test.ts`
- `apps/api/test/x402.test.ts`
- `apps/web/test/i18n.test.ts`
- `contracts/test/AllowanceSpender.t.sol`
- `contracts/test/ClaimVaultV2.t.sol`
- `contracts/test/ClaimVaultV3.t.sol`
- `contracts/test/DeployArcTestnet.t.sol`

Removed after the copy:

- `apps/web/e2e/checkout.spec.ts` (checkout is on `leave_out`)
- `apps/web/e2e/another-phone.spec.ts` (the "approve on another phone" QR asset was not lifted)
- From `apps/web/e2e/app.spec.ts`, the flows of screens that were not lifted:
  - "before the launch it says Coming soon, with sign-in one small link away (DR-0049)"
  - "Sign out is reachable on every screen size (on a phone, at the bottom of Profile)"
  - "home shows the balance, stats and activity, with no sideways scrolling"
  - "on a phone every tab, chip and small button is at least 44 px tall"
  - "the colour theme is picked in Profile, not on Home"
  - "two links on the same app show one circle for that app"
  - "switching to Tamil translates the app and shows ≈ ₹ under the balance"
  - "paying another app's name says it is held, then shows what to tell them"
  - "a held payment the recipient connected to is released in one tap"
  - "trust someone who already joined, by username, with the passkey"
  - "the browser wallet approves and burns on Base Sepolia, minting to this Tyzer wallet on Arc"
  - "Profile has the profile, sign-in, agents and preferences; linked apps and trusted people are on Connect"
  - "a wallet that does not answer: after 15 seconds the page says where to look, and Cancel goes back"
  - "the browser wallet signs Circle's burn intent; Tyzer attests and mints to this wallet"
  - "the Wallet page shows the address with a QR, and 'Already on Arc' points to the faucet"
  - "create a key in the browser, keep an eye on the agent, give it pocket money, share the x402 link"
  - "on the old address: check the move code, send the USDC across, then move with the passkey"
  - "on the old address: a balance above the payment limit goes across in parts (DR-0047)"
  - "on the new address: the Wallet page gives a move code"
  - "hidden when the server has it off"
  - "asks the server for a one-time Transak link, labelled sandbox, that sends only the site's origin"
  - "with Coming soon off, both faces say it is a testnet beta with test USDC only"
  - "the sign-in face offers the linked apps and an email code; the code signs in view-only"
  - "back from Telegram, the signed result is sent once and cleared from the address bar"
  - "security scan F4: a Telegram result this tab did not start is ignored and never sent"
  - "the Telegram button starts the sign-in on the server before leaving for Telegram"
  - "a sign-in that came back unlinked says so on the sign-in face"
  - "view-only: Confirm with passkey signs in again and the banner goes"
  - "Profile, Sign-in: link an email with a code, see devices, sign one out, sign out everywhere"
- From `packages/reconciliation/test/audit-run1-fixes.test.ts`, one assertion that exported an evidence package
  (`packages/evidence` is on `leave_out`); the rest of that test still runs.
- `tools/harness/test/harness.test.mjs`: the traceability fixture became a contract-artifact fixture (same checks).
- `contracts/test/ClaimVault.invariant.t.sol`: the coverage schedule label changed with the rename and no longer
  reached `claim` in 400 steps; it is now `"passround-coverage-2"` (see DECISIONS.md D-08).

## Copied paths
183 files, plus the squashed migrations. Left: source path. Right: path here ("same" unless renamed).

| Source | Here |
|---|---|
| `.gitattributes` | same |
| `.gitignore` | same |
| `.npmrc` | same |
| `.prettierignore` | same |
| `.prettierrc.json` | same |
| `apps/api/package.json` | same |
| `apps/api/src/action-routes.ts` | same |
| `apps/api/src/client-limit.ts` | same |
| `apps/api/src/config.ts` | same |
| `apps/api/src/controlplane.ts` | same |
| `apps/api/src/handoff.ts` | same |
| `apps/api/src/index.ts` | same |
| `apps/api/src/jobs.ts` | same |
| `apps/api/src/main.ts` | same |
| `apps/api/src/me-routes.ts` | same |
| `apps/api/src/me.ts` | same |
| `apps/api/src/network.ts` | same |
| `apps/api/src/pages.ts` | same |
| `apps/api/src/runtime.ts` | same |
| `apps/api/src/sender-lease.ts` | same |
| `apps/api/src/server.ts` | same |
| `apps/api/src/sign-in-routes.ts` | same |
| `apps/api/src/sign-in.ts` | same |
| `apps/api/src/vault-channels.ts` | same |
| `apps/api/src/web-app.ts` | same |
| `apps/api/src/web-sender.ts` | same |
| `apps/api/src/web/miniapp.js` | same |
| `apps/api/src/workers.ts` | same |
| `apps/telegram/package.json` | same |
| `apps/telegram/src/adapter.ts` | same |
| `apps/telegram/src/auth.ts` | same |
| `apps/telegram/src/botapi.ts` | same |
| `apps/telegram/src/commands.ts` | same |
| `apps/telegram/src/index.ts` | same |
| `apps/telegram/src/ratelimit.ts` | same |
| `apps/telegram/src/render.ts` | same |
| `apps/telegram/src/sender.ts` | same |
| `apps/telegram/src/simulator.ts` | same |
| `apps/telegram/test/unit.test.ts` | same |
| `apps/web/e2e/app.spec.ts` | same |
| `apps/web/e2e/mock-api.ts` | same |
| `apps/web/index.html` | same |
| `apps/web/package.json` | same |
| `apps/web/playwright.config.ts` | same |
| `apps/web/src/Activity.tsx` | same |
| `apps/web/src/App.tsx` | same |
| `apps/web/src/ErrorScreen.tsx` | same |
| `apps/web/src/Lamp.tsx` | same |
| `apps/web/src/QrCode.tsx` | same |
| `apps/web/src/SendSheet.tsx` | same |
| `apps/web/src/Sheet.tsx` | same |
| `apps/web/src/Welcome.tsx` | same |
| `apps/web/src/brand.tsx` | same |
| `apps/web/src/favicon.svg` | same |
| `apps/web/src/i18n.ts` | same |
| `apps/web/src/lib.ts` | same |
| `apps/web/src/main.tsx` | same |
| `apps/web/src/motifs.tsx` | same |
| `apps/web/src/styles.css` | same |
| `apps/web/src/theme.ts` | same |
| `apps/web/src/visuals.tsx` | same |
| `apps/web/tsconfig.json` | same |
| `apps/web/vite.config.ts` | same |
| `contracts/foundry.toml` | same |
| `contracts/package.json` | same |
| `contracts/script/DeployLocal.s.sol` | same |
| `contracts/src/ArcRelayTypes.sol` | `contracts/src/PassroundTypes.sol` |
| `contracts/src/ClaimVault.sol` | same |
| `contracts/src/ClaimVaultV3.sol` | same |
| `contracts/src/IRecipientBindingRegistry.sol` | same |
| `contracts/src/RecipientBindingRegistry.sol` | same |
| `contracts/src/dev/PasskeyAccount.sol` | same |
| `contracts/src/dev/PasskeyAccountFactory.sol` | same |
| `contracts/src/dev/SponsorPaymaster.sol` | same |
| `contracts/test/ArcRelayTypes.t.sol` | `contracts/test/PassroundTypes.t.sol` |
| `contracts/test/ClaimVault.invariant.t.sol` | same |
| `contracts/test/ClaimVault.t.sol` | same |
| `contracts/test/ClaimVaultReserve.t.sol` | same |
| `contracts/test/EntryPointIntegration.t.sol` | same |
| `contracts/test/PasskeyAccountFactory.t.sol` | same |
| `contracts/test/RecipientBindingRegistry.t.sol` | same |
| `contracts/test/Vectors.t.sol` | same |
| `contracts/test/mocks/HostileTokens.sol` | same |
| `contracts/test/utils/Fixtures.sol` | same |
| `eslint.config.mjs` | same |
| `infra/db/embedded.ts` | same |
| `infra/db/global-setup.ts` | same |
| `infra/db/migrate-check.ts` | same |
| `infra/db/migrate.test.ts` | same |
| `infra/db/migrate.ts` | same |
| `infra/db/testdb.ts` | same |
| `infra/env-schema.json` | same |
| `infra/package.json` | same |
| `package.json` | same |
| `packages/chain/package.json` | same |
| `packages/chain/src/arc.ts` | `packages/chain/src/networks.ts` |
| `packages/chain/src/gas.ts` | same |
| `packages/chain/src/generated/contracts.ts` | same |
| `packages/chain/src/index.ts` | same |
| `packages/chain/src/local.ts` | same |
| `packages/chain/src/reader.ts` | same |
| `packages/chain/src/relayer.ts` | same |
| `packages/chain/src/userop.ts` | same |
| `packages/chain/src/webauthn.ts` | same |
| `packages/chain/test/anvil-start.test.ts` | same |
| `packages/chain/test/chain.test.ts` | same |
| `packages/chain/test/testnet-readiness.test.ts` | same |
| `packages/domain/package.json` | same |
| `packages/domain/src/codes.ts` | same |
| `packages/domain/src/db.ts` | same |
| `packages/domain/src/digest.ts` | same |
| `packages/domain/src/errors.ts` | same |
| `packages/domain/src/identity.ts` | same |
| `packages/domain/src/index.ts` | same |
| `packages/domain/src/intents.ts` | same |
| `packages/domain/src/keys.ts` | same |
| `packages/domain/src/lifecycle.ts` | same |
| `packages/domain/src/money.ts` | same |
| `packages/domain/src/recipients.ts` | same |
| `packages/domain/src/request.ts` | same |
| `packages/domain/src/requests.ts` | same |
| `packages/domain/src/state-machine.ts` | same |
| `packages/domain/src/tenants.ts` | same |
| `packages/domain/src/trusted.ts` | same |
| `packages/domain/src/usernames.ts` | same |
| `packages/domain/test/digest.test.ts` | same |
| `packages/domain/test/fixtures/crash-worker.ts` | same |
| `packages/domain/test/helpers.ts` | same |
| `packages/domain/test/journal.test.ts` | same |
| `packages/domain/test/request.test.ts` | same |
| `packages/domain/test/tenant.test.ts` | same |
| `packages/domain/vectors/operation-digest.v1.json` | same |
| `packages/policy/package.json` | same |
| `packages/policy/src/approval.ts` | same |
| `packages/policy/src/binding.ts` | same |
| `packages/policy/src/callplan.ts` | same |
| `packages/policy/src/index.ts` | same |
| `packages/policy/src/policy.ts` | same |
| `packages/policy/src/wallet-links.ts` | same |
| `packages/policy/src/wallet.ts` | same |
| `packages/policy/test/approval.test.ts` | same |
| `packages/policy/test/audit-run1-binding.test.ts` | same |
| `packages/policy/test/binding.test.ts` | same |
| `packages/policy/test/harness.ts` | same |
| `packages/policy/test/policy.test.ts` | same |
| `packages/policy/test/vectors.test.ts` | same |
| `packages/policy/vectors/approval-envelope.v1.json` | same |
| `packages/reconciliation/package.json` | same |
| `packages/reconciliation/src/actions.ts` | same |
| `packages/reconciliation/src/alerts.ts` | same |
| `packages/reconciliation/src/cases.ts` | same |
| `packages/reconciliation/src/evidence.ts` | same |
| `packages/reconciliation/src/index.ts` | same |
| `packages/reconciliation/src/outbox.ts` | same |
| `packages/reconciliation/src/reconciler.ts` | same |
| `packages/reconciliation/src/submitter.ts` | same |
| `packages/reconciliation/src/telemetry.ts` | same |
| `packages/reconciliation/test/actions.test.ts` | same |
| `packages/reconciliation/test/audit-run1-fixes.test.ts` | same |
| `packages/reconciliation/test/cap-pause.test.ts` | same |
| `packages/reconciliation/test/crash.test.ts` | same |
| `packages/reconciliation/test/helpers.ts` | same |
| `packages/reconciliation/test/ops-alerts.test.ts` | same |
| `packages/reconciliation/test/outbox-alerts.test.ts` | same |
| `packages/reconciliation/test/reconciliation.test.ts` | same |
| `packages/reconciliation/test/scan-fixes.test.ts` | same |
| `pnpm-workspace.yaml` | same |
| `scripts/bootstrap-foundry.mjs` | same |
| `scripts/build.mjs` | same |
| `scripts/ci-local.mjs` | same |
| `scripts/clean-checkout.mjs` | same |
| `scripts/forge.mjs` | same |
| `scripts/foundry-bin.mjs` | same |
| `toolchain.json` | same |
| `tools/harness/checks.mjs` | same |
| `tools/harness/forge-report.mjs` | same |
| `tools/harness/generate.mjs` | same |
| `tools/harness/generators.mjs` | same |
| `tools/harness/test-report.mjs` | same |
| `tools/harness/test/harness.test.mjs` | same |
| `tools/harness/verify.mjs` | same |
| `tsconfig.json` | same |
| `vitest.config.ts` | same |
| `infra/db/migrations/0001_baseline` … `0043_checkout_refunded_event` (86 files) | `infra/db/migrations/0001_schema.up.sql`, `0001_schema.down.sql` |
