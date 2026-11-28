// Passround product constants (02-TDD.md sections 3-6, 01-PRD.md section 5). Integers are bigint.
// The numeric ones are mirrored in contracts/src/PassroundTypes.sol; packages/stocks/test/constants.test.ts
// fails if the two disagree.

export const BASE_MAINNET_CHAIN_ID = 8453n;
export const BASE_SEPOLIA_CHAIN_ID = 84532n;

/** Every live Coinbase tokenized stock has 8 decimals (API and decimals() onchain, 28 Nov 2026). */
export const STOCK_DECIMALS = 8n;
/** Fixed-point base of the B20 UI multiplier. */
export const WAD = 10n ** 18n;

/** A gift has 1 to 50 slots; one slot is one claim. */
export const MIN_SLOTS = 1n;
export const MAX_SLOTS = 50n;

/** Claim window after max(now, notBefore): at least 1 hour, at most 30 days; 7 days when the sender does not say. */
export const MIN_WINDOW_SECONDS = 3_600n;
export const MAX_WINDOW_SECONDS = 30n * 86_400n;
export const DEFAULT_EXPIRY_SECONDS = 7n * 86_400n;

/** A gift message is plain text, at most 140 characters. */
export const MESSAGE_MAX_LENGTH = 140n;
/** A claim ticket is valid for 10 minutes. */
export const TICKET_LIFETIME_SECONDS = 600n;

/** Owner actions that widen risk wait 2 days (cap raises, enabling an asset, a new compliance signer). */
export const CAP_RAISE_DELAY_SECONDS = 2n * 86_400n;
export const SIGNER_CHANGE_DELAY_SECONDS = 2n * 86_400n;

/** Default excluded countries (ISO 3166-1 alpha-2); the owner added GB on 2026-11-28 (DECISIONS.md D-21). */
export const DEFAULT_EXCLUDED_COUNTRIES: readonly string[] = ["US", "GB", "CU", "IR", "KP", "SY"];

/** Read-only Tokenized Stocks API. No trailing slash: `/v1/tokenized-stocks/` answers 404 (checked 28 Nov 2026). */
export const STOCKS_API_BASE = "https://api.coinbase.com/v1/tokenized-stocks";

/** B20 precompiles (docs.base.org B20 constants; same addresses on Base and Base Sepolia). */
export const POLICY_REGISTRY = "0x8453000000000000000000000000000000000002";
export const B20_FACTORY = "0xB20f000000000000000000000000000000000000";

/** B20 policy scopes: keccak256 of the scope name. */
export const TRANSFER_SENDER_POLICY = "0xb81736c875ab819dd97f59f2a6542cfb731ad52b4ae15a6f24df2fb02b0327f5";
export const TRANSFER_RECEIVER_POLICY = "0x8a4b3fa2d8b921852bc0089c6ef0958aa6961897be36fd731330fe2cd23f8363";
export const TRANSFER_EXECUTOR_POLICY = "0x10be5173aff2a44e748bd9acd8b19fe34689581398a9db7ba2fb671e786ff7d8";
