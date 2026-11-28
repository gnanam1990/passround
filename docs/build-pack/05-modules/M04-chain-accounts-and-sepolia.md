# M04 — Base chain, accounts, gas, Base Sepolia deploy

**Goal:** the lifted chain layer points at Base; passkey accounts work; the vault and a test stock are live on Base Sepolia; Builder Code suffix is attached.

**Read first:** `02-TDD.md` 5, `docs/SPIKES.md` (S2, S3, S5).

**Tests first:** config tests (refuse unknown chain ids, require addresses per environment); user-op builder adds the Builder Code suffix to `callData`; batch `approve + fund` encoding; paymaster allowlist only accepts vault and token `approve`.

**Steps**
1. Replace `packages/chain/src/arc.ts` with `base.ts` (8453, 84532, RPC primary/secondary, sequencer URL, EntryPoint per S2).
2. Gas in ETH; remove gas-in-USDC in `packages/policy/src/approval.ts`; paymaster always on.
3. Deploy scripts with chain-id checks; deploy to Base Sepolia: factory, paymaster, vault, test stock (S3), and fund the paymaster with testnet ETH [HUMAN if a faucet account is needed].
4. Configure the vault: enable the test stock with tiny caps; set the compliance signer (2-day delay → for testnet use a constructor parameter, documented).
5. Builder Code: [HUMAN] owner registers the app on dashboard.base.org and gives the code; suffix on every user op and relayer tx.
6. Verify contracts on Sepolia BaseScan.

**Definition of Done**
- [ ] A scripted run on Base Sepolia: create two passkey accounts, mint test stock to A, A funds a 2-slot gift, B claims slot 1 with a ticket, slot 2 refunds after a short expiry. All tx hashes in `PROVEN.md`.
- [ ] Builder Code suffix decoded from those txs.
- [ ] Addresses in `deployments/base-sepolia.json`.
Commit: `feat: M04 Base chain layer and Sepolia deployment`. Post: first Sepolia gift claimed, with links.
