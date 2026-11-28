// Builds the gift services from the runtime config: chain clients, the asset directory (live B20 reads on Base, a
// plain token locally), the route context and one worker tick. The chat adapters plug in the sender directory, the
// claim principal and the notice sender (M06); until then drafts answer UNKNOWN_SENDER and claims 401.
import type pg from "pg";
import type { FastifyRequest } from "fastify";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { GasPolicy } from "@passround/chain";
import {
  cachedStats,
  dbSenderDirectory,
  dispatchGiftNotices,
  purgeEligibility,
  reconcileAll,
  refundExpiredGifts,
  StockCatalog,
  verifyClaimPrincipal,
  type AssetDirectory,
  type AssetEntry,
  type ClaimPrincipal,
  type GiftDeps,
  type GiftNotice,
  type SenderDirectory,
} from "@passround/gifts";
import { POLICY_REGISTRY, readMultiplier, TRANSFER_RECEIVER_POLICY, WAD } from "@passround/stocks";
import type { GiftConfig } from "./gift-config.ts";
import type { GiftRouteContext } from "./gift-routes.ts";
import { webPrincipal } from "./web-routes.ts";

const TOKEN_ABI = parseAbi([
  "function policyId(bytes32 scope) view returns (uint64)",
  "function isPaused(uint8 feature) view returns (bool)",
]);
const REGISTRY_ABI = parseAbi([
  "function policyExists(uint64 policyId) view returns (bool)",
  "function isAuthorized(uint64 policyId, address account) view returns (bool)",
]);
/** The B20 pause feature index for TRANSFER (as read in the M01 spikes). */
const FEATURE_TRANSFER = 0;

/** A live Base B20 stock: the multiplier, the receiver transfer policy and the TRANSFER pause flag come from chain. */
export function b20Asset(client: PublicClient, symbol: string, address: Address): AssetEntry {
  return {
    symbol,
    address,
    multiplier: () => readMultiplier(client as never, address),
    async policy(account) {
      const pid = (await client.readContract({
        address,
        abi: TOKEN_ABI,
        functionName: "policyId",
        args: [TRANSFER_RECEIVER_POLICY as Hex],
      })) as bigint;
      const exists = (await client.readContract({
        address: POLICY_REGISTRY as Address,
        abi: REGISTRY_ABI,
        functionName: "policyExists",
        args: [pid],
      })) as boolean;
      const authorized = exists
        ? ((await client.readContract({
            address: POLICY_REGISTRY as Address,
            abi: REGISTRY_ABI,
            functionName: "isAuthorized",
            args: [pid, account],
          })) as boolean)
        : null;
      const paused = (await client.readContract({
        address,
        abi: TOKEN_ABI,
        functionName: "isPaused",
        args: [FEATURE_TRANSFER],
      })) as boolean;
      return { authorized, paused };
    },
  };
}

/** A plain local token (the DevToken): multiplier 1, no policy, never paused. */
export function plainAsset(symbol: string, address: Address): AssetEntry {
  return { symbol, address, multiplier: async () => WAD, policy: async () => ({ authorized: null, paused: false }) };
}

export function assetDirectory(entries: AssetEntry[]): AssetDirectory {
  return {
    bySymbol: (s) => entries.find((e) => e.symbol.toUpperCase() === s.trim().toUpperCase()),
    byAddress: (a) => entries.find((e) => e.address.toLowerCase() === a.toLowerCase()),
    all: () => [...entries],
  };
}

export interface GiftRuntimeInput {
  config: GiftConfig;
  pool: pg.Pool;
  tenantId: string;
  chain: Chain;
  rpcUrl: string;
  chainId: bigint;
  local: boolean;
  relayerKey: Hex;
  addresses: { entryPoint: Address; factory: Address; paymaster: Address };
  rp: { origin: string; rpId: string };
  builderCode: string | null;
  explorer: string;
  /** The server's gas policy (config.gas): fee caps on Base, fixed fees on a local chain. */
  gas: GasPolicy;
  log: (event: string, fields: Record<string, unknown>) => void;
  /** Filled in by the chat adapters (M06). */
  senders?: SenderDirectory;
  principal?: (req: FastifyRequest) => Promise<ClaimPrincipal | null>;
  sendNotice?: (n: GiftNotice) => Promise<void>;
}

export interface GiftRuntime {
  deps: GiftDeps;
  routes: GiftRouteContext;
  /** One worker tick: reconcile, expiry refunds, notices, privacy purge. Every step runs; errors are collected. */
  work(): Promise<void>;
  /** The chat adapter (M06) sets where notices go. */
  setNoticeSender(send: (n: GiftNotice) => Promise<void>): void;
  /** M06: the Telegram gift bot, when Telegram is configured (the webhook route hands it gift commands). */
  telegramBot?: { handleMessage(m: never): Promise<boolean> };
  /** M08: the Discord and LINE gift bots, when their flags are on (the server registers their webhooks). */
  channels?: import("./channel-routes.ts").ChannelRouteContext;
}

/** The claim page sends the chat adapter's principal token in this header. */
export const CLAIM_PRINCIPAL_HEADER = "passround-claim";

export function headerPrincipal(key: Hex) {
  return async (req: FastifyRequest): Promise<ClaimPrincipal | null> => {
    const token = req.headers[CLAIM_PRINCIPAL_HEADER];
    const giftId = (req.params as { giftId?: string } | undefined)?.giftId;
    if (typeof token !== "string" || typeof giftId !== "string" || !/^0x[0-9a-f]{64}$/.test(giftId)) return null;
    return verifyClaimPrincipal(key, giftId as Hex, token);
  };
}

export function buildGiftRuntime(i: GiftRuntimeInput): GiftRuntime {
  const transport = http(i.rpcUrl, { timeout: 15_000, retryCount: 2 });
  const publicClient = createPublicClient({ chain: i.chain, transport }) as PublicClient;
  const relayer = createWalletClient({ account: privateKeyToAccount(i.relayerKey), chain: i.chain, transport });
  const entries = i.config.assets.map((a) =>
    i.local ? plainAsset(a.symbol, a.address) : b20Asset(publicClient, a.symbol, a.address),
  );
  const deps: GiftDeps = {
    pool: i.pool,
    tenantId: i.tenantId,
    chainId: i.chainId,
    publicClient,
    relayer,
    compliance: privateKeyToAccount(i.config.complianceKey),
    addresses: { ...i.addresses, vault: i.config.vault },
    assets: assetDirectory(entries),
    senders: i.senders ?? dbSenderDirectory({ pool: i.pool, tenantId: i.tenantId }),
    identitySalt: i.config.identitySalt,
    challengeKey: i.config.challengeKey,
    builderCode: i.builderCode,
    excludedCountries: i.config.excludedCountries,
    allowUnknownSignal: i.config.allowUnknownSignal,
    publicBaseUrl: i.config.publicBaseUrl,
    rp: i.rp,
    gas: i.gas,
    log: i.log,
  };
  const catalog = new StockCatalog((url) => fetch(url));
  let catalogAt = 0;
  const routes: GiftRouteContext = {
    deps,
    internalToken: i.config.internalToken,
    // M07b: a web session plus a link gift secret also counts (signed-in link gifts).
    principal: i.principal ?? webPrincipal(deps, headerPrincipal(i.config.principalKey)),
    countrySignal: i.config.countrySignal,
    edgeSecret: i.config.edgeSecret,
    stats: cachedStats(deps, { fromBlock: i.config.startBlock, explorer: i.explorer }),
    catalog,
  };
  const confirmations = i.local ? 0n : 2n;
  let sendNotice = i.sendNotice;
  return {
    deps,
    routes,
    setNoticeSender(send) {
      sendNotice = send;
    },
    async work() {
      const errors: unknown[] = [];
      const step = async (fn: () => Promise<unknown>) => {
        try {
          await fn();
        } catch (e) {
          errors.push(e);
        }
      };
      await step(() => reconcileAll(deps, { startBlock: i.config.startBlock, confirmations }));
      await step(() => refundExpiredGifts(deps));
      if (sendNotice) await step(() => dispatchGiftNotices(deps, sendNotice!));
      await step(() => purgeEligibility(deps));
      if (!i.local && Date.now() - catalogAt > 86_400_000)
        await step(async () => {
          await catalog.refresh();
          catalogAt = Date.now();
        });
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, `${errors.length} gift worker steps failed`);
    },
  };
}
