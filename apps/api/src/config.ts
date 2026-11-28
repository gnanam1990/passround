// Process configuration from environment variables (names: infra/env-schema.json). Everything is
// validated before any connection is opened; an invalid or unsafe configuration stops the process.
// Mainnet is refused outright: the capped-mainnet gate (T-036) is not satisfied by this build.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { getAddress, type Address, type Hex } from "viem";
import { baseNetwork, BASE_SEPOLIA, type GasPolicy } from "@passround/chain";
import { loadGiftConfig, type GiftConfig } from "./gift-config.ts";
import { keyMaterialFromEnv, type KeyMaterial } from "@passround/domain";

/** "local" runs on anvil. The Base environments are M00 placeholders; M04 wires them. */
export type Environment = "local" | "base-sepolia" | "base-mainnet";

export interface RuntimeConfig {
  environment: Environment;
  tenantId: string;
  databaseUrl: string;
  chainId: bigint;
  rpcPrimary: string;
  rpcSecondary: string | null;
  addresses: {
    usdc: Address;
    entryPoint: Address;
    vault: Address;
    registry: Address;
    factory: Address;
    paymaster: Address | null;
    /** DR-0008 small-payment allowance; null disables it. */
    allowanceSpender: Address | null;
  };
  /** Symbol of the deployment's asset (M02: one asset; M03 adds the per-asset allowlist). Decimals are always 8. */
  assetSymbol: string;
  /** Base Builder Code (ERC-8021 suffix on user operations and relayer transactions), or null. */
  /** Stock gifts (M05); null when GIFT_VAULT_ADDRESS is not set. */
  gifts: GiftConfig | null;
  /** D-77: false on a gifts-only server (no ClaimVault or binding registry): the old payment flow is off. */
  payments: boolean;
  builderCode: string | null;
  sponsorship: boolean;
  gas: GasPolicy;
  logChunkBlocks: bigint;
  relayerKey: Hex;
  bindingSignerKey: Hex;
  keyMaterial: KeyMaterial;
  approvalOrigin: string;
  rpId: string;
  /** DR-0041: the old host during a domain move (WEBAUTHN_LEGACY_ORIGIN), or null. */
  legacyOrigin: { origin: string; rpId: string } | null;
  operatorSessionSecret: string;
  telegram: { botToken: string; webhookSecret: string; botUsername: string; apiBase: string } | null;
  /** M08: gift channels beyond Telegram, each behind its own flag (Slack is not built: docs/SPIKES.md S7). */
  giftChannels: {
    discord: { publicKey: string; botToken: string; apiBase: string } | null;
    line: { channelSecret: string; accessToken: string; apiBase: string } | null;
  };
  /** DR-0031: website wallets allowed in any 24 hours (0 turns website creation off). */
  webWalletDailyCap: number;
  /** Audit run-2 F-24: proxies in front of the server whose X-Forwarded-For entry is trusted (0 = none). */
  trustProxyHops: number;
  /** Audit run-2 F-24 follow-up: request header with the client address set by the edge (Render: true-client-ip). */
  clientIpHeader: string | null;
  /** DR-0049: the website shows "Coming soon" to signed-out visitors (sign-in stays behind a small link). */
  siteComingSoon: boolean;
  /** DR-0060: sign in to the website with a linked chat account; null fields are off (no email sign-in). */
  signIn: import("./sign-in.ts").SignInConfig;
  /** DR-0016: public contact shown on the privacy, terms and data-deletion pages; null shows the bot. */
  operatorContact: string | null;
  http: { host: string; port: number };
  workerIntervalMs: number;
  /** What a payment to someone without a wallet does (DR-0003). Default RESERVE. */
  unlinkedRecipientMode: "RESERVE" | "INVITE_THEN_CLAIM";
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid configuration:\n- ${problems.join("\n- ")}`);
  }
}

/**
 * Resolves a key reference without ever accepting the key inline: `env:NAME` reads another variable,
 * `file:/path` reads a file (for mounted secrets). Hardware/KMS references are not implemented yet
 * (BLOCKED_EXTERNAL) and are refused rather than guessed.
 */
export function resolveKeyRef(ref: string, env: NodeJS.ProcessEnv): Hex {
  let raw: string | undefined;
  if (ref.startsWith("env:")) raw = env[ref.slice(4)];
  else if (ref.startsWith("file:")) raw = readFileSync(ref.slice(5), "utf8");
  else throw new Error("key references must be env:NAME or file:/path (KMS references are not supported yet)");
  const v = (raw ?? "").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(v)) throw new Error("referenced key is not a 32-byte hex private key");
  return v as Hex;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const problems: string[] = [];
  const need = (name: string): string => {
    const v = env[name]?.trim();
    if (!v) problems.push(`${name} is required`);
    return v ?? "";
  };
  const addr = (name: string, required = true): Address | null => {
    const v = env[name]?.trim();
    if (!v) {
      if (required) problems.push(`${name} is required`);
      return null;
    }
    try {
      return getAddress(v);
    } catch {
      problems.push(`${name} is not an address`);
      return null;
    }
  };
  const int = (name: string, fallback: bigint): bigint => {
    const v = env[name]?.trim();
    if (!v) return fallback;
    if (!/^\d+$/.test(v)) {
      problems.push(`${name} must be a non-negative integer`);
      return fallback;
    }
    return BigInt(v);
  };

  const environment = need("PASSROUND_ENVIRONMENT");
  if (environment === "base-mainnet") {
    throw new ConfigError(["base-mainnet is refused: the mainnet release (M09) is not part of this build"]);
  }
  if (environment && environment !== "local" && environment !== "base-sepolia")
    problems.push("PASSROUND_ENVIRONMENT must be local or base-sepolia");
  const remote = environment === "base-sepolia";
  if ((env.MAINNET_RELEASE_AUTHORIZED ?? "false") !== "false")
    problems.push("MAINNET_RELEASE_AUTHORIZED must be false");

  const tenantId = need("PASSROUND_TENANT_ID");
  if (tenantId && !/^[0-9a-f-]{36}$/.test(tenantId)) problems.push("PASSROUND_TENANT_ID must be a UUID");
  const chainId = int("BASE_CHAIN_ID", 0n);
  if (!env.BASE_CHAIN_ID) problems.push("BASE_CHAIN_ID is required");
  if (remote && chainId !== BASE_SEPOLIA.chainId)
    problems.push(`BASE_CHAIN_ID must be ${BASE_SEPOLIA.chainId} for base-sepolia`);

  const rpcPrimary = need("BASE_RPC_URL_PRIMARY");
  const rpcSecondary = env.BASE_RPC_URL_SECONDARY?.trim() || null;
  for (const [n, u] of [
    ["BASE_RPC_URL_PRIMARY", rpcPrimary],
    ["BASE_RPC_URL_SECONDARY", rpcSecondary],
  ] as const) {
    if (u && !/^https?:\/\//.test(u)) problems.push(`${n} must be an http(s) URL`);
    else if (u && remote && !u.startsWith("https://")) problems.push(`${n} must be https on Base`);
  }

  // D-77: a gifts-only server sets GIFT_VAULT_ADDRESS and none of the old payment contracts.
  const hasClaimVault = Boolean(env.CLAIM_VAULT_ADDRESS?.trim());
  const hasRegistry = Boolean(env.BINDING_REGISTRY_ADDRESS?.trim());
  const giftsOnly = Boolean(env.GIFT_VAULT_ADDRESS?.trim()) && !hasClaimVault && !hasRegistry;
  if (hasClaimVault !== hasRegistry)
    problems.push("set both CLAIM_VAULT_ADDRESS and BINDING_REGISTRY_ADDRESS, or neither for a gifts-only server");
  const usdc = addr("USDC_ADDRESS", !giftsOnly);
  const entryPoint = addr("ENTRYPOINT_ADDRESS");
  // TODO(M02): USDC_ADDRESS becomes the per-asset stock allowlist (ENABLED_ASSETS).
  const network = baseNetwork(chainId);
  if (remote && network && entryPoint && entryPoint !== network.entryPoint)
    problems.push(`ENTRYPOINT_ADDRESS must be the canonical EntryPoint v0.8 ${network.entryPoint}`);
  const assetSymbol = giftsOnly ? env.ASSET_SYMBOL?.trim() || "GIFT" : need("ASSET_SYMBOL");
  if (assetSymbol && !/^[A-Za-z0-9.]{1,16}$/.test(assetSymbol))
    problems.push("ASSET_SYMBOL must be 1-16 letters, digits or dots");
  const builderCode = env.BUILDER_CODE?.trim() || null;
  if (builderCode !== null && !/^[A-Za-z0-9_]{1,64}$/.test(builderCode))
    problems.push("BUILDER_CODE must be 1-64 letters, digits or underscores");
  const vault = addr("CLAIM_VAULT_ADDRESS", !giftsOnly);
  const registry = addr("BINDING_REGISTRY_ADDRESS", !giftsOnly);
  const factory = addr("ACCOUNT_FACTORY_ADDRESS");
  const paymaster = addr("PAYMASTER_ADDRESS", false);
  const allowanceSpender = addr("ALLOWANCE_SPENDER_ADDRESS", false);
  const sponsorship = (env.SPONSOR_GAS ?? "false").trim() === "true";
  if (sponsorship && !paymaster) problems.push("SPONSOR_GAS=true needs PAYMASTER_ADDRESS");
  if (remote && !sponsorship) problems.push("SPONSOR_GAS must be true on Base: gas is always sponsored");

  const gas: GasPolicy = remote
    ? {
        mode: "CHAIN",
        // D-76: Base levels (base fee about 0.005 gwei); a spike above the cap stops new operations.
        maxFeePerGasCap: int("GAS_MAX_FEE_PER_GAS_WEI", 100_000_000n),
        maxPriorityFeePerGasCap: int("GAS_MAX_PRIORITY_FEE_PER_GAS_WEI", 10_000_000n),
      }
    : { mode: "FIXED" };

  const keyRef = (name: string): Hex => {
    const ref = need(name);
    if (!ref) return "0x" as Hex;
    try {
      return resolveKeyRef(ref, env);
    } catch (e) {
      problems.push(`${name}: ${(e as Error).message}`);
      return "0x" as Hex;
    }
  };
  const relayerKey = keyRef("RELAYER_KEY_REF");
  // D-77: a gifts-only server has no binding registry, so its binding signer is a throwaway key that signs nothing.
  const bindingSignerKey =
    giftsOnly && !env.BINDING_SIGNER_KEY_REF?.trim()
      ? (`0x${randomBytes(32).toString("hex")}` as Hex)
      : keyRef("BINDING_SIGNER_KEY_REF");
  if (relayerKey.length === 66 && relayerKey.toLowerCase() === bindingSignerKey.toLowerCase())
    problems.push("the relayer and the binding signer must be different keys");
  const gifts = loadGiftConfig(
    env,
    { remote, resolveKeyRef: (ref) => resolveKeyRef(ref, env), otherKeys: [relayerKey, bindingSignerKey] },
    problems,
  );

  let keyMaterial: KeyMaterial = { kek: Buffer.alloc(0), commitmentKey: Buffer.alloc(0), keyVersion: 1 };
  try {
    keyMaterial = keyMaterialFromEnv(env);
  } catch (e) {
    problems.push((e as Error).message);
  }

  const approvalOrigin = need("APPROVAL_WEB_ORIGIN").replace(/\/$/, "");
  const rpId = need("WEBAUTHN_RP_ID");
  if (approvalOrigin && remote && !approvalOrigin.startsWith("https://"))
    problems.push("APPROVAL_WEB_ORIGIN must be https:// (Telegram Mini Apps and passkeys need TLS)");
  if (approvalOrigin && rpId) {
    try {
      const host = new URL(approvalOrigin).hostname;
      if (host !== rpId && !host.endsWith(`.${rpId}`))
        problems.push("WEBAUTHN_RP_ID must be the approval origin's host or a parent domain of it");
    } catch {
      problems.push("APPROVAL_WEB_ORIGIN is not a URL");
    }
  }
  // DR-0041: the old host during a domain move. Passkeys made there keep working there; nothing new is made there.
  const legacyRaw = (env.WEBAUTHN_LEGACY_ORIGIN ?? "").trim().replace(/\/$/, "");
  let legacyOrigin: { origin: string; rpId: string } | null = null;
  if (legacyRaw) {
    try {
      const u = new URL(legacyRaw);
      if (u.protocol !== "https:" || u.origin !== legacyRaw)
        problems.push("WEBAUTHN_LEGACY_ORIGIN must be an https:// origin with no path");
      else if (legacyRaw === approvalOrigin || u.hostname === rpId)
        problems.push("WEBAUTHN_LEGACY_ORIGIN must be the old host, not APPROVAL_WEB_ORIGIN");
      else legacyOrigin = { origin: legacyRaw, rpId: u.hostname };
    } catch {
      problems.push("WEBAUTHN_LEGACY_ORIGIN is not a URL");
    }
  }
  const operatorSessionSecret = need("OPERATOR_SESSION_SECRET");
  if (operatorSessionSecret && operatorSessionSecret.length < 32)
    problems.push("OPERATOR_SESSION_SECRET must be at least 32 characters");

  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  let telegram: RuntimeConfig["telegram"] = null;
  if (botToken) {
    const webhookSecret = need("TELEGRAM_WEBHOOK_SECRET");
    const botUsername = need("TELEGRAM_BOT_USERNAME").replace(/^@/, "");
    if (webhookSecret && webhookSecret.length < 32)
      problems.push("TELEGRAM_WEBHOOK_SECRET must be at least 32 characters");
    telegram = {
      botToken,
      webhookSecret,
      botUsername,
      apiBase: env.TELEGRAM_API_BASE?.trim() || "https://api.telegram.org",
    };
  }

  // M08: Discord and LINE gifts are off unless their flag is "true" and their credentials are set.
  const flag = (n: string) => env[n]?.trim().toLowerCase() === "true";
  const giftChannels: RuntimeConfig["giftChannels"] = { discord: null, line: null };
  if (flag("GIFTS_DISCORD_ENABLED")) {
    const publicKey = need("DISCORD_PUBLIC_KEY");
    const discordBotToken = need("DISCORD_BOT_TOKEN");
    if (publicKey && !/^[0-9a-fA-F]{64}$/.test(publicKey))
      problems.push("DISCORD_PUBLIC_KEY must be 64 hex characters");
    giftChannels.discord = {
      publicKey,
      botToken: discordBotToken,
      apiBase: (env.DISCORD_API_BASE?.trim() || "https://discord.com/api/v10").replace(/\/+$/, ""),
    };
  }
  if (flag("GIFTS_LINE_ENABLED"))
    giftChannels.line = {
      channelSecret: need("LINE_CHANNEL_SECRET"),
      accessToken: need("LINE_CHANNEL_ACCESS_TOKEN"),
      apiBase: (env.LINE_API_BASE?.trim() || "https://api.line.me").replace(/\/+$/, ""),
    };

  // DR-0031: each website wallet is a sponsored deployment; this caps them per 24 hours (0 = off).
  const capRaw = env.WEB_WALLET_DAILY_CAP?.trim();
  const webWalletDailyCap = capRaw ? Number(capRaw) : 50;
  if (!Number.isInteger(webWalletDailyCap) || webWalletDailyCap < 0 || webWalletDailyCap > 10_000)
    problems.push("WEB_WALLET_DAILY_CAP must be a whole number from 0 to 10000");

  // Audit run-2 F-24: per-client website limits need the client address. Render puts one proxy in front (1).
  const hopsRaw = env.TRUST_PROXY_HOPS?.trim();
  const trustProxyHops = hopsRaw ? Number(hopsRaw) : 0;
  if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0 || trustProxyHops > 5)
    problems.push("TRUST_PROXY_HOPS must be a whole number from 0 to 5");
  // Render puts Cloudflare in front, which sets True-Client-IP to the real client. X-Forwarded-For is refused here:
  // its left-hand entries are written by the client.
  const clientIpHeader = env.CLIENT_IP_HEADER?.trim().toLowerCase() || null;
  if (clientIpHeader && (!/^[a-z0-9-]{1,40}$/.test(clientIpHeader) || clientIpHeader === "x-forwarded-for"))
    problems.push("CLIENT_IP_HEADER must be a header name such as true-client-ip (not x-forwarded-for)");

  // DR-0049: before the mainnet launch the website greets visitors with "Coming soon".
  const comingSoonRaw = (env.SITE_COMING_SOON ?? "false").trim();
  if (comingSoonRaw !== "true" && comingSoonRaw !== "false") problems.push("SITE_COMING_SOON must be true or false");
  const siteComingSoon = comingSoonRaw === "true";

  const discordApplicationId = env.DISCORD_APPLICATION_ID?.trim() || null;
  if (discordApplicationId && !/^[0-9]{17,20}$/.test(discordApplicationId))
    problems.push("DISCORD_APPLICATION_ID must be the numeric application id");

  // DR-0060: which website sign-ins are on, e.g. "telegram,x,discord". Each needs its provider set up too.
  const signInList = (env.WEB_SIGN_IN ?? "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  for (const p of signInList)
    if (!["telegram", "x", "discord"].includes(p))
      problems.push("WEB_SIGN_IN lists only telegram, x and discord, separated by commas");
  const signIn: RuntimeConfig["signIn"] = { telegram: null, x: null, discord: null, email: false };
  if (signInList.includes("telegram")) {
    if (!telegram) problems.push("WEB_SIGN_IN=telegram needs TELEGRAM_BOT_TOKEN and TELEGRAM_BOT_USERNAME");
    else signIn.telegram = { botToken: telegram.botToken, botUsername: telegram.botUsername };
  }
  if (signInList.includes("x")) {
    const id = env.X_OAUTH2_CLIENT_ID?.trim() ?? "";
    const secret = env.X_OAUTH2_CLIENT_SECRET?.trim() ?? "";
    if (id.length < 10 || secret.length < 20)
      problems.push("WEB_SIGN_IN=x needs X_OAUTH2_CLIENT_ID and X_OAUTH2_CLIENT_SECRET");
    else
      signIn.x = {
        clientId: id,
        clientSecret: secret,
        authBase: (env.X_AUTH_BASE?.trim() || "https://x.com").replace(/\/+$/, ""),
        apiBase: (env.X_API_BASE?.trim() || "https://api.x.com").replace(/\/+$/, ""),
      };
  }
  if (signInList.includes("discord")) {
    const secret = env.DISCORD_CLIENT_SECRET?.trim() ?? "";
    if (!discordApplicationId || secret.length < 16)
      problems.push("WEB_SIGN_IN=discord needs DISCORD_APPLICATION_ID and DISCORD_CLIENT_SECRET");
    else
      signIn.discord = {
        clientId: discordApplicationId,
        clientSecret: secret,
        authBase: (env.DISCORD_AUTH_BASE?.trim() || "https://discord.com").replace(/\/+$/, ""),
        apiBase: (env.DISCORD_API_BASE?.trim() || "https://discord.com/api/v10").replace(/\/+$/, ""),
      };
  }
  const operatorContact = env.OPERATOR_CONTACT?.trim() || null;
  if (operatorContact && (operatorContact.length > 200 || /[<>"\s]/.test(operatorContact)))
    problems.push("OPERATOR_CONTACT must be one email address or https:// link, without spaces");

  const databaseUrl = need("DATABASE_URL");
  const unlinkedRecipientMode = (env.UNLINKED_RECIPIENT_MODE?.trim() ||
    "RESERVE") as RuntimeConfig["unlinkedRecipientMode"];
  if (unlinkedRecipientMode !== "RESERVE" && unlinkedRecipientMode !== "INVITE_THEN_CLAIM")
    problems.push("UNLINKED_RECIPIENT_MODE must be RESERVE or INVITE_THEN_CLAIM");
  const port = Number(int("PORT", 8080n));
  if (port < 1 || port > 65535) problems.push("PORT must be 1-65535");

  if (problems.length) throw new ConfigError(problems);
  return {
    environment: environment as Environment,
    tenantId,
    databaseUrl,
    chainId,
    rpcPrimary,
    rpcSecondary,
    addresses: {
      // D-77: the zero address stands in for the old payment contracts on a gifts-only server; nothing reads them.
      usdc: usdc ?? ZERO_ADDRESS,
      entryPoint: entryPoint!,
      vault: vault ?? ZERO_ADDRESS,
      registry: registry ?? ZERO_ADDRESS,
      factory: factory!,
      paymaster,
      allowanceSpender,
    },
    assetSymbol,
    builderCode,
    gifts,
    payments: !giftsOnly,
    sponsorship,
    gas,
    logChunkBlocks: int("BASE_LOG_CHUNK_BLOCKS", BASE_SEPOLIA.maxLogRangeBlocks),
    relayerKey,
    bindingSignerKey,
    keyMaterial,
    approvalOrigin,
    rpId,
    legacyOrigin,
    operatorSessionSecret,
    telegram,
    giftChannels,
    signIn,
    webWalletDailyCap,
    trustProxyHops,
    clientIpHeader,
    siteComingSoon,
    operatorContact,
    http: { host: env.HOST?.trim() || "0.0.0.0", port },
    workerIntervalMs: Number(int("WORKER_INTERVAL_MS", 5_000n)),
    unlinkedRecipientMode,
  };
}
