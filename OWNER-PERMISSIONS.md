# Owner permissions — PassroundVault

Source: `contracts/src/PassroundVault.sol` (02-TDD.md section 3.3). The owner is a single address chosen at deployment
(a multisig on mainnet, see `INTEGRATION.md`).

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

## What the owner can never do
- Move gift funds. No owner function calls the token; `test_noOwnerPathMovesGiftFunds` calls every owner function with
  hostile arguments on a funded vault and checks that no balance moves and the gift is unchanged.
- Block an expiry refund (`refundExpired`, anyone may call after expiry) or a cancel (`cancel`, the gift's sender).
  Neither checks the pause flag or the signer.
- Change a gift's terms, amounts, slots, unlock time or expiry after funding.
- Take a fee, upgrade the contract, or rescue tokens.

## What the compliance signer can do
- Sign claim tickets (valid at most 10 minutes, one nonce each, one slot per identity per gift).
- Sign "not eligible" verdicts, which can only pay a slot back to the gift's own sender.

A signer can never send a slot to an address of its choosing: a claim must be sent by the ticket's recipient itself.

## Limits that remain
- A token-level block (the stock's own transfer policy or pause) makes claims and refunds revert; the slot stays open and
  can be retried. There is no admin path around a token-level block.
- Assets and the first signer passed to the constructor are active at once; that happens before anyone can fund.
