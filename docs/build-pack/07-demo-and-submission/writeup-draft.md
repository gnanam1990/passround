# Write-up draft (for the form and README)

**Passround — gift a tokenized stock in any chat.**

Passround lets you give a tokenized stock to a person or a whole group inside Telegram, Discord, Slack or LINE. The receiver claims with a passkey: no wallet app, no seed phrase, no gas. Before the claim, Passround checks eligibility (country, age and the token's own transfer policy). A gift can have a message and an unlock date. If the receiver is not eligible, or nobody claims before expiry, the stock returns to the sender, and the owner cannot block that.

It answers Base's idea 1.4: message, unlock date, eligibility before claim, clear ownership before acceptance (the sender can cancel), expiry and clean refunds.

**What existed before the quest:** the owner's chat-payments engine Tyzer (USDC on Arc testnet): chat adapters, passkey accounts, the claim-or-refund vault pattern, reconciliation.
**Built during the quest:** stock support (8-decimal B20, multipliers, registry, corporate-action notices), slots and group gifts, unlock dates, the eligibility engine with signed claim tickets and verdict refunds, permissionless expiry refunds, per-stock caps with a timelock, Base deployment, Builder Code attribution, the Base-themed web app, the stats page.

**Limits:** unaudited; small caps; eligibility is a declaration plus a country signal and the token's policy, not KYC; the passkey account is our own implementation; claims depend on the issuer not pausing or blocking the token.
