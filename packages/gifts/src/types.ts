// Shared types for the gift services (02-TDD.md 7).
import type pg from "pg";
import type { Account, Address, Chain, Hex, LocalAccount, PublicClient, Transport, WalletClient } from "viem";
import type { GasPolicy } from "@passround/chain";

/** A passkey's P-256 public key (all the gift services need; credential ids live with the client). */
export interface P256Key {
  qx: Hex;
  qy: Hex;
}

/** A stock the deployment accepts, with the live reads the services need. */
export interface AssetEntry {
  symbol: string;
  address: Address;
  /** Current UI multiplier (WAD). */
  multiplier(): Promise<bigint>;
  /** The token's own transfer policy for `account` (null when the token sets none) and its TRANSFER pause flag. */
  policy(account: Address): Promise<{ authorized: boolean | null; paused: boolean }>;
}

export interface AssetDirectory {
  bySymbol(symbol: string): AssetEntry | undefined;
  byAddress(address: Address): AssetEntry | undefined;
  all(): AssetEntry[];
}

/** Maps a chat sender to their passkey account (the adapters own this mapping, M06). */
export interface SenderDirectory {
  accountFor(channel: GiftChannel, platformUserId: string): Promise<{ account: Address; key: P256Key } | null>;
}

export type GiftChannel = "telegram" | "discord" | "slack" | "line" | "web";

export interface GiftDeps {
  pool: pg.Pool;
  tenantId: string;
  chainId: bigint;
  publicClient: PublicClient;
  /** Relays user operations (the paymaster's bundler) and sends verdict and expiry refunds. */
  relayer: WalletClient<Transport, Chain, Account>;
  /** Signs claim tickets and verdicts; its key never leaves this object and is never logged. */
  compliance: LocalAccount;
  addresses: { entryPoint: Address; factory: Address; paymaster: Address; vault: Address };
  assets: AssetDirectory;
  senders: SenderDirectory;
  /** Server secret for identity and chat commitments (32 bytes). */
  identitySalt: Hex;
  /** Server secret for claim challenge tokens (32 bytes). */
  challengeKey: Hex;
  builderCode: string | null;
  excludedCountries: readonly string[];
  allowUnknownSignal: boolean;
  publicBaseUrl: string;
  rp: { origin: string; rpId: string };
  /** Fixed fees (tests only); otherwise `gas` decides. */
  fees?: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  /** CHAIN: fees quoted from the chain (2x base fee + priority) under the caps. FIXED or absent: local fixed fees. */
  gas?: GasPolicy;
  now?: () => Date;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export class GiftError extends Error {
  constructor(
    readonly code: GiftErrorCode,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "GiftError";
  }
}

export type GiftErrorCode =
  | "INVALID_REQUEST"
  | "UNKNOWN_TICKER"
  | "UNKNOWN_SENDER"
  | "AMOUNT_TOO_SMALL"
  | "CAP_EXCEEDED"
  | "ASSET_DISABLED"
  | "FUNDING_PAUSED"
  | "BAD_WINDOW"
  | "NOT_FOUND"
  | "NOT_OPEN"
  | "NOT_UNLOCKED"
  | "EXPIRED"
  | "APPROVAL_EXPIRED"
  | "BAD_PASSKEY"
  | "NO_PASSKEY"
  | "BAD_LINK"
  | "ALREADY_LINKED"
  | "NOT_IN_AUDIENCE"
  | "ALREADY_TAKEN"
  | "RATE_LIMITED"
  | "SIMULATION_FAILED"
  | "SUBMIT_FAILED"
  | "GAS_PRICE_HIGH";

export const nowOf = (d: GiftDeps): Date => (d.now ? d.now() : new Date());
