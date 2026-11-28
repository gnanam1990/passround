# Passround — Technical design

## 1. Architecture
```mermaid
flowchart LR
  subgraph Chat
    TG[Telegram bot]
    DC[Discord bot]
    SL[Slack app]
    LN[LINE bot]
  end
  WEB[Web app + claim pages]
  API[apps/api: Fastify]
  DB[(PostgreSQL)]
  KEEP[Keeper workers: reconciler, refunds, corporate actions]
  SIGN[Compliance signer]
  REL[Relayer / bundler]
  subgraph Base
    VAULT[PassroundVault]
    ACC[Passkey accounts + factory]
    PM[SponsorPaymaster]
    B20[B20 stock tokens]
    EP[EntryPoint v0.8]
  end
  STOCKS[Tokenized Stocks API]
  TG & DC & SL & LN --> API
  WEB --> API
  API --> DB
  API --> SIGN
  API --> REL --> EP --> ACC --> VAULT
  PM --> EP
  VAULT <--> B20
  KEEP --> DB
  KEEP --> REL
  KEEP --> STOCKS
  KEEP -->|eth_getLogs, eth_call| Base
```

## 2. Components
| Component | Path | Responsibility |
|---|---|---|
| Vault | `contracts/src/PassroundVault.sol` | Escrow of raw stock units in slots; claim with ticket; refunds; caps; owner permissions |
| Types | `contracts/src/PassroundTypes.sol` | Structs, typehashes, channel codes, reason codes |
| Accounts | `contracts/src/account/PasskeyAccount.sol`, `PasskeyAccountFactory.sol`, `SponsorPaymaster.sol` | Lifted from Tyzer `dev/` |
| Test token | `contracts/test/mocks/MockB20.sol` | 8 decimals, multiplier, policy and pause hooks, memo transfers |
| Stocks | `packages/stocks` | registry from API, raw↔UI maths, corporate-action reader |
| Eligibility | `packages/eligibility` | pure rules, EIP-712 typed data for tickets and verdicts |
| Domain/policy/reconciliation/chain | `packages/*` | lifted, made token-agnostic |
| API | `apps/api` | routes, workers, pages, channel adapters |
| Telegram | `apps/telegram` | lifted adapter, new commands |
| Web | `apps/web` | React app |

## 3. Contracts

### 3.1 Interface
```solidity
// SPDX-License-Identifier: <chosen in M00>
pragma solidity 0.8.30;

interface IPassroundVault {
    enum SlotState { NONE, OPEN, CLAIMED, REFUNDED_EXPIRED, REFUNDED_INELIGIBLE, CANCELLED }

    struct GiftTerms {
        address asset;              // allowlisted B20 stock token
        uint96  amountPerSlot;      // raw units (8 decimals)
        uint16  slots;              // 1..50
        uint64  notBefore;          // unix seconds; 0 = now
        uint64  expiresAt;          // unix seconds; > notBefore + MIN_WINDOW
        bytes32 audience;           // identity commitment (one person), chat commitment (group) or link-secret commitment
        bytes32 messageHash;        // keccak256 of the offchain message, or 0
        bytes32 salt;               // makes giftId unique
        uint8   channel;            // channel code (Telegram, Discord, Slack, LINE, Web, Link)
    }

    struct ClaimTicket {
        bytes32 giftId;
        uint16  slot;
        address recipient;          // the claimer's passkey account
        bytes32 identity;           // commitment of the claimer's chat identity (one claim per identity)
        uint64  validUntil;         // short: now + 10 minutes
        bytes32 nonce;
    }

    struct IneligibleVerdict {
        bytes32 giftId;
        uint16  slot;
        bytes32 identity;
        bytes32 reason;             // e.g. keccak256("DECLARED_EXCLUDED_COUNTRY"), keccak256("DECLINED")
        uint64  issuedAt;
    }

    event GiftFunded(bytes32 indexed giftId, address indexed sender, address indexed asset, uint96 amountPerSlot, uint16 slots, uint64 notBefore, uint64 expiresAt, bytes32 audience, uint8 channel);
    event SlotClaimed(bytes32 indexed giftId, uint16 slot, address indexed recipient, bytes32 identity);
    event SlotRefunded(bytes32 indexed giftId, uint16 slot, SlotState reason, address to);
    event AssetConfigured(address indexed asset, bool enabled, uint96 maxPerSlot, uint128 maxGiftTotal, uint128 maxSenderOpen, uint128 maxAssetOpen);
    event CapRaiseQueued(address indexed asset, bytes32 configHash, uint64 executableAt);
    event SignerChanged(address indexed signer, uint64 activeAt);
    event SignerRevoked(address indexed signer);
    event FundingPaused(bool paused);

    function fund(GiftTerms calldata t) external returns (bytes32 giftId);           // msg.sender = sender account
    function claim(ClaimTicket calldata t, bytes calldata signerSig) external;       // msg.sender must equal t.recipient
    function refundIneligible(IneligibleVerdict calldata v, bytes calldata signerSig) external; // anyone may submit
    function refundExpired(bytes32 giftId, uint16[] calldata slots) external;        // anyone, after expiresAt
    function cancel(bytes32 giftId, uint16[] calldata slots) external;               // sender only, unclaimed slots
    function slotState(bytes32 giftId, uint16 slot) external view returns (SlotState);
    function openAmount(address asset) external view returns (uint256);
    function senderOpen(address sender, address asset) external view returns (uint256);
}
```

### 3.2 Behaviour
- `giftId = keccak256(abi.encode(block.chainid, address(this), msg.sender, t))`. Reverts if it exists.
- `fund`: checks funding not paused, asset enabled, `1 ≤ slots ≤ 50`, `amountPerSlot ≥ 1`, `amountPerSlot ≤ maxPerSlot`, `amountPerSlot × slots ≤ maxGiftTotal`, sender open + total ≤ `maxSenderOpen`, asset open + total ≤ `maxAssetOpen`, `expiresAt ≥ max(now, notBefore) + MIN_WINDOW` (1 hour), `expiresAt ≤ max(now, notBefore) + MAX_WINDOW` (30 days). Pulls `amountPerSlot × slots` with `transferFromWithMemo(sender, vault, total, giftId)` if available (else `transferFrom`) and **requires the vault balance to rise by exactly `total`** (kept from Tyzer).
- `claim`: `msg.sender == t.recipient`; `block.timestamp ≥ notBefore`; `block.timestamp ≤ expiresAt`; slot OPEN; `t.validUntil ≥ block.timestamp`; nonce unused; identity not used on this gift; signature from the active compliance signer over EIP-712 `ClaimTicket`. Effects first (state CLAIMED, counters), then `transferWithMemo(recipient, amountPerSlot, giftId)`, then exact-delta check. If the token reverts (policy, pause), the whole call reverts and the slot stays OPEN.
- `refundIneligible`: slot OPEN, verdict signed by the active signer (or by a signer revoked less than 2 days ago is **not** accepted), pays the gift's sender, state REFUNDED_INELIGIBLE.
- `refundExpired`: `block.timestamp > expiresAt`, each listed slot OPEN, pays the sender, state REFUNDED_EXPIRED. Anyone may call.
- `cancel`: `msg.sender == sender`, slots OPEN, state CANCELLED, pays the sender.
- Refund transfers that revert (sender blocked by policy, token paused) revert the call; the slot stays OPEN and can be retried. No admin rescue exists (documented limit).
- No fee. No owner withdrawal. No upgradeability.
- Reentrancy guard on all state-changing functions; checks-effects-interactions.

### 3.3 Owner permissions (all listed in README and `OWNER-PERMISSIONS.md`)
| Action | Delay |
|---|---|
| Enable a new asset or raise any cap | queued, executable after **2 days** |
| Disable an asset (no new gifts) or lower a cap | immediate |
| Pause / unpause new gifts | immediate |
| Set a new compliance signer | active after **2 days** |
| Revoke the active signer (claims stop until a new signer is active; refunds and cancels continue) | immediate |
| Transfer ownership | two-step (`Ownable2Step`) |
The owner can never move gift funds, block refunds or cancels, or change a gift's terms.

### 3.4 Invariants (Foundry invariant tests)
1. For every asset: `token.balanceOf(vault) ≥ openAmount(asset)`, and `openAmount(asset) = Σ amountPerSlot over OPEN slots`.
2. A slot pays out at most once; its state only moves from OPEN to one terminal state.
3. No claim before `notBefore` or after `expiresAt`.
4. No refund to anyone but the gift's sender.
5. `refundExpired` and `cancel` are never blocked by pause or by signer revocation.
6. One identity claims at most one slot per gift.
7. Raw amounts paid equal raw amounts pulled; multiplier changes never change raw amounts.

### 3.5 Caps at first mainnet deploy (raw units set per asset from the NAV on deploy day)
| Cap | Target value |
|---|---|
| `maxPerSlot` | about USD 10 |
| `maxGiftTotal` | about USD 25 |
| `maxSenderOpen` | about USD 50 |
| `maxAssetOpen` | about USD 300 |
Assets at launch: 3 liquid stocks chosen in M09 from the snapshot (for example NVDAc, TSLAc, AAPLc ⚠ confirm symbols and supply).

## 4. Units
- Stock raw units have 8 decimals. `uiMultiplier` is a WAD.
- `toUIAmount(raw, m) = raw × m / 1e18` (floor). `fromUIAmount(ui, m) = ui × 1e18 / m` (floor). Display only.
- The sender types shares; the app converts with `fromUIAmount` at the current multiplier, shows both, and the vault stores raw units.
- Split: `perSlot = floor(totalRaw / slots)`; pulled = `perSlot × slots`. If `perSlot = 0`, refuse.
- Vectors: `08-reference/schemas/ui-units-vectors.json`, `split-vectors.json`. Solidity and TypeScript must pass the same vectors.

## 5. Accounts, gas and attribution
- Each user gets a Tyzer-style passkey account (ERC-4337 v0.8, CREATE2 factory). The address is counterfactual; it is deployed on first user operation.
- The sender's gift is one user operation that batches `approve(vault, total)` and `vault.fund(terms)` (no `permit`: ECDSA only).
- The claim is one user operation from the receiver's account calling `vault.claim`.
- Gas: `SponsorPaymaster` sponsors only calls to the vault and the stock tokens' `approve`, with per-operation gas caps (Tyzer pattern). S2 decides bundler path.
- Refunds after expiry and verdict refunds are plain transactions from the relayer.
- Builder Code: `Attribution.toDataSuffix({ codes: [BUILDER_CODE] })` appended to each user operation's `callData` and to relayer transactions' calldata.

## 6. Eligibility
### 6.1 Inputs (per claim attempt)
| Field | Source | Stored |
|---|---|---|
| `declaredCountry` (ISO 3166-1 alpha-2) | receiver answers | yes |
| `declaredAdult` (boolean) | receiver answers | yes |
| `signalCountry` (ISO-2 or null) | edge header or geo-IP (S6) | country code only, never the IP |
| `policyAuthorized` (boolean or null) | `isAuthorized(transferPolicyId, recipient)` on the token, only if `policyExists` | yes |
| `paused` (boolean) | token `isPaused(TRANSFER)` | yes |
| `excluded` (set) | config `EXCLUDED_COUNTRIES`, default `US,GB,CU,IR,KP,SY` (owner, 2026-11-28; Crimea, DNR, LNR open) | config |

### 6.2 Rules (pure function, evaluated in this order)
| # | Condition | Result | Slot |
|---|---|---|---|
| 1 | receiver chose "Send it back" | INELIGIBLE_FINAL `DECLINED` | refund now (verdict) |
| 2 | `declaredCountry ∈ excluded` | INELIGIBLE_FINAL `DECLARED_EXCLUDED_COUNTRY` | refund now (verdict) |
| 3 | `declaredAdult = false` | INELIGIBLE_FINAL `UNDER_18` | refund now (verdict) |
| 4 | `signalCountry ∈ excluded` | RETRY `SIGNAL_EXCLUDED_COUNTRY` | stays open |
| 5 | `signalCountry = null` and `ALLOW_UNKNOWN_SIGNAL = false` | RETRY `SIGNAL_UNKNOWN` | stays open |
| 6 | `policyAuthorized = false` | RETRY `TOKEN_POLICY_BLOCKS_ADDRESS` | stays open |
| 7 | `paused = true` | RETRY `TOKEN_PAUSED` | stays open |
| 8 | otherwise | ELIGIBLE | ticket issued |
Table vectors: `08-reference/schemas/eligibility-vectors.json`.

### 6.3 Tickets and verdicts
- EIP-712 domain: `{ name: "Passround", version: "1", chainId, verifyingContract: vault }`.
- Types exactly as the structs in 3.1. `validUntil = now + 600`.
- The server issues a ticket only after: a WebAuthn assertion proves the receiver controls `recipient`; the receiver's chat identity matches the gift's audience (named person, chat membership, or link secret); rules return ELIGIBLE.
- `identity = keccak256(abi.encode(channel, platformUserId, IDENTITY_SALT))`. The salt is a server secret so identities cannot be guessed from chain data.

## 7. Server
### 7.1 Data model (PostgreSQL; one squashed migration from Tyzer plus these tables)
```sql
create table gifts (
  id text primary key,                 -- giftId hex
  sender_account text not null,
  asset text not null,
  amount_per_slot_raw numeric(38,0) not null,
  slots smallint not null,
  not_before timestamptz not null,
  expires_at timestamptz not null,
  audience_kind text not null check (audience_kind in ('person','chat','link')),
  audience_commitment text not null,
  message text,                        -- max 140 chars, plain text
  channel text not null,
  chat_ref text,                       -- platform chat id, never shown publicly
  status text not null,                -- DRAFT, APPROVED, FUNDED, CLOSED
  fund_tx text,
  created_at timestamptz not null default now()
);
create table gift_slots (
  gift_id text references gifts(id),
  slot smallint not null,
  state text not null,                 -- OPEN, CLAIMED, REFUNDED_EXPIRED, REFUNDED_INELIGIBLE, CANCELLED
  identity_commitment text,
  recipient_account text,
  tx_hash text,
  updated_at timestamptz not null default now(),
  primary key (gift_id, slot)
);
create table eligibility_checks (
  id bigserial primary key,
  gift_id text not null,
  slot smallint not null,
  identity_commitment text not null,
  declared_country char(2),
  declared_adult boolean,
  signal_country char(2),
  policy_authorized boolean,
  token_paused boolean,
  result text not null,
  reason text not null,
  created_at timestamptz not null default now()
);
create table tickets (
  nonce text primary key,
  gift_id text not null,
  slot smallint not null,
  recipient_account text not null,
  valid_until timestamptz not null,
  used_tx text
);
create table corporate_actions (
  asset text not null,
  action_id text not null,
  status text not null,
  multiplier_before numeric(38,0),
  multiplier_after numeric(38,0),
  seen_at timestamptz not null default now(),
  notified_at timestamptz,
  primary key (asset, action_id)
);
```

### 7.2 HTTP API
| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/gifts/draft` | internal, from adapters: validate command, compute raw split, return approval URL |
| GET | `/a/:approvalId` | approval page (passkey), lifted from Tyzer |
| GET | `/g/:giftCode` | gift card and claim page |
| POST | `/v1/claims/:giftId/start` | WebAuthn challenge for the receiver's account |
| POST | `/v1/claims/:giftId/eligibility` | body `{ slot, declaredCountry, declaredAdult, assertion }` → `{ result, reason, ticket?, signature? }` |
| POST | `/v1/claims/:giftId/decline` | final decline → verdict refund submitted by relayer |
| GET | `/v1/me/holdings` | balances in raw and UI units |
| GET | `/v1/public/stats` | counts with BaseScan links |
| GET | `/v1/public/stocks` | cached registry (symbol, name, icon, address, multiplier) |
All inputs validated with schemas from `08-reference/schemas/`. Errors use one envelope `{ ok, data, error }`.

### 7.3 Workers
- Reconciler (lifted): watches vault events from the last safe block, idempotent, backfills gaps, updates `gift_slots`, sends chat notices through the outbox.
- Expiry refunder: every minute, finds FUNDED gifts past `expires_at` with OPEN slots, submits `refundExpired` in batches of up to 20 slots.
- Corporate-action watcher: every 10 minutes reads `uiMultiplier()` for assets with open gifts and new `Announcement` events; looks up `/corporate-actions/{id}`; notifies once per gift.
- Registry refresher: daily `GET /` of the Tokenized Stocks API, all pages.

## 8. Sequences
```mermaid
sequenceDiagram
  participant S as Sender (chat)
  participant B as Bot
  participant A as API
  participant W as Approval page
  participant V as Vault
  S->>B: /give 1 NVDA to this group 5 slots opens Fri
  B->>A: draft(command, chat, sender)
  A-->>B: approval URL + preview (shares, raw, times)
  S->>W: open, passkey approve
  W->>A: signed user op (approve + fund)
  A->>V: submit via bundler/relayer
  V-->>A: GiftFunded (reconciler)
  A->>B: post gift card with 5 Claim buttons
```
```mermaid
sequenceDiagram
  participant R as Receiver
  participant P as Claim page
  participant A as API
  participant V as Vault
  R->>P: tap Claim (slot 3)
  P->>A: start → WebAuthn challenge
  R->>P: passkey + country + 18+
  P->>A: eligibility(slot, answers, assertion)
  A->>A: rules (pure) → ELIGIBLE
  A-->>P: ticket + signature
  P->>A: signed user op claim(ticket, sig)
  A->>V: submit
  V-->>A: SlotClaimed → bot posts "claimed"
```
Ineligible final: eligibility returns INELIGIBLE_FINAL → API signs a verdict → relayer calls `refundIneligible` → bot tells the sender "slot 3 returned: receiver not eligible".
Expired: worker calls `refundExpired` → bot posts the refund.

## 9. Security and threat model
| Threat | Control |
|---|---|
| Compliance signer key stolen → tickets for an attacker's address | caps; signer key separate from owner and relayer; immediate revoke; signer change delayed 2 days; tickets valid 10 minutes |
| Slot draining by bots in public groups | one claim per identity per gift; Telegram/Discord identity from the platform's signed data; rate limits per identity and per IP; optional "named members only" gifts |
| Replay of tickets | nonce mapping; `validUntil`; `recipient == msg.sender` |
| Griefing refunds with fake verdicts | verdicts only from the signer; only for final reasons the receiver chose |
| Vault cap filled by one sender to block others | per-sender open cap as well as per-asset cap |
| Token pause or policy block during escrow | claim and refund revert cleanly and can be retried; UI shows the state |
| Multiplier change during escrow | raw units escrowed; display recomputed; notice sent |
| Message injection (XSS, chat formatting) | 140 chars, plain text, escaped per channel; CSP nonce pages (lifted) |
| US users | rules 2 and 4; senders gated at first gift; copy says "not available in the US"; documented limit: a VPN user who lies can pass |
| Phishing look-alike bots | gift cards link only to the app's own domain; bot handles listed on the site |
| Personal data | store country codes only; no IP, no ID; delete eligibility rows 30 days after the gift closes |

## 10. Config (see `08-reference/env.example`)
Chain id and RPC URLs, contract addresses, bundler/paymaster URLs, keys (owner never on the server), `BUILDER_CODE`, `EXCLUDED_COUNTRIES`, `ALLOW_UNKNOWN_SIGNAL`, `COUNTRY_SIGNAL_SOURCE`, `IDENTITY_SALT`, bot tokens, `PUBLIC_BASE_URL`, `DATABASE_URL`.

## 11. Repo tree (target)
```
passround/
  CLAUDE.md  README.md  LIFTED.md  DECISIONS.md  PROVEN.md  OWNER-PERMISSIONS.md  LICENSE
  contracts/  src/{PassroundVault,PassroundTypes}.sol  src/account/*  test/*  script/*
  packages/{domain,policy,reconciliation,chain,stocks,eligibility}/
  apps/{api,telegram,web}/
  infra/db/  scripts/check-lift.mjs  docs/build-pack/  docs/posts/
  .github/workflows/ci.yml  .github/pull_request_template.md
```

## 12. Deployment
- Contracts: Foundry scripts `DeploySepolia.s.sol`, `DeployMainnet.s.sol` (chain-id checks 84532 / 8453); verify on BaseScan.
- Server: one web service plus PostgreSQL on a host chosen by the owner [HUMAN] (Tyzer used Render; any host with HTTPS and a stable domain works). One relayer key means one server instance.
- Domain with HTTPS; Telegram WebApp requires HTTPS.
