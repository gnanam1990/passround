// Production wiring: one config -> pool, readers, relayer, signer, adapters, workers and the HTTP app.
// A read-only preflight checks every assumption the money paths rely on (chain id, contract code and
// wiring, USDC decimals, registry tenant and signer, paymaster ownership, database schema, tenant and
// policy) and the process refuses to serve if any required check fails.
import pg from "pg";
import { erc20Abi, http, type Address } from "viem";
import type { FastifyInstance } from "fastify";
import {
  baseChain,
  baseNetwork,
  ChainReader,
  ClaimVaultArtifact,
  EoaRelayer,
  localChain,
  PasskeyAccountFactoryArtifact,
  RecipientBindingRegistryArtifact,
  DEFAULT_GAS,
  sponsorCapsShortfall,
  SponsorPaymasterArtifact,
  type RelyingParty,
  type SponsorGasCaps,
} from "@passround/chain";
import {
  bufToHex,
  DOMAINS,
  providerErrorSummary,
  TenantKeys,
  withAdminTx,
  withTenantTx,
  type JournalDeps,
} from "@passround/domain";
import {
  activePolicyDigest,
  BindingWorker,
  EoaBindingRelay,
  getActivePolicy,
  invitationHook,
  LocalBindingSigner,
  RelayerAccountProvisioner,
  type ApprovalDeps,
  type BindingDeps,
} from "@passround/policy";
import { OutboxDispatcher } from "@passround/reconciliation";
import { botApiGiftApi, BotApiClient, GiftBot, TelegramChannelSender, TokenBucket } from "@passround/telegram";
import { loadMigrations } from "@passround/infra/migrate";
import { STOCK_DECIMALS } from "@passround/stocks";
import type { RuntimeConfig } from "./config.ts";
import type { ControlPlane } from "./controlplane.ts";
import { runLifecycleJobs } from "./jobs.ts";
import { buildServer } from "./server.ts";
import { runWorkersOnce } from "./workers.ts";
import { buildGiftRuntime } from "./gift-runtime.ts";
import type { ChannelRouteContext } from "./channel-routes.ts";
import { DiscordGiftBot, discordRestApi } from "./channels/discord.ts";
import { LineGiftBot, lineRestApi } from "./channels/line.ts";
import { combineNoticeSenders, type GiftNotice } from "@passround/gifts";
import { SenderLease } from "./sender-lease.ts";
import {
  openPaymentsOnOtherVaults,
  recordedVaultChannels,
  vaultAcceptsChannel,
  vaultChannelCodes,
} from "./vault-channels.ts";

export interface PreflightCheck {
  check: string;
  ok: boolean;
  required: boolean;
  detail?: string;
}

export interface Runtime {
  config: RuntimeConfig;
  cp: ControlPlane;
  app: FastifyInstance;
  relayer: EoaRelayer;
  readers: ChainReader[];
  preflight(): Promise<{ ok: boolean; checks: PreflightCheck[] }>;
  startWorkers(): () => Promise<void>;
  /** DR-0048: asks the current sender for this relayer key to hand the lease to this process. */
  announceSender(): Promise<void>;
  close(): Promise<void>;
}

/** One JSON line per event on stdout; messages are already redacted by their producers. */
export function log(event: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(
    `${JSON.stringify({ at: new Date().toISOString(), event, ...fields }, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}\n`,
  );
}

export function buildRuntime(
  config: RuntimeConfig,
  opts: {
    pool?: pg.Pool;
    /**
     * DR-0045: the server process (main.ts) sets this. Only the process holding the sender lease sends with the
     * relayer key or runs the workers, so a deploy that briefly runs two processes never has two senders.
     */
    singleSender?: boolean;
  } = {},
): Runtime {
  const pool = opts.pool ?? new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
  const chain =
    config.environment === "local" ? localChain(config.rpcPrimary) : baseChain(config.chainId, config.rpcPrimary);
  const a = config.addresses;
  const readerAddresses = { entryPoint: a.entryPoint, usdc: a.usdc, registry: a.registry, vault: a.vault };
  const transport = (url: string) => http(url, { timeout: 15_000, retryCount: 2 });
  const readers = [
    new ChainReader(transport(config.rpcPrimary), readerAddresses, "primary", {
      logChunkBlocks: config.logChunkBlocks,
    }),
  ];
  if (config.rpcSecondary)
    readers.push(
      new ChainReader(transport(config.rpcSecondary), readerAddresses, "secondary", {
        logChunkBlocks: config.logChunkBlocks,
      }),
    );
  const relayer = new EoaRelayer({
    transport: transport(config.rpcPrimary),
    chain,
    privateKey: config.relayerKey,
    entryPoint: a.entryPoint,
    maxFeePerGasCap: config.gas.mode === "CHAIN" ? config.gas.maxFeePerGasCap : undefined,
    ...(opts.singleSender ? { senderGate: () => lease!.ensure() } : {}),
  });
  // DR-0048: the worker tick in progress, so a hand-over can wait for it.
  let currentTick: Promise<void> = Promise.resolve();
  const lease: SenderLease | null = opts.singleSender
    ? new SenderLease(config.databaseUrl, relayer.address, {
        onChange: (held) => log(held ? "sender_lease_acquired" : "sender_lease_released", {}),
        drainWorkers: () => currentTick,
        drainSends: () => relayer.idle(),
        onHandover: (info) => log("sender_handover", info),
      })
    : null;
  const signer = new LocalBindingSigner(config.bindingSignerKey);
  const material = config.keyMaterial;
  const deployment = {
    chainId: config.chainId,
    vault: a.vault,
    bindingRegistry: a.registry,
    usdc: a.usdc,
    asset: { symbol: config.assetSymbol, decimals: Number(STOCK_DECIMALS) },
    entryPoint: a.entryPoint,
    paymaster: a.paymaster ?? undefined,
    // DR-0010: the V1 set until the preflight has confirmed the recorded extra channels onchain.
    vaultChannelCodes: vaultChannelCodes([]),
  };
  const rp: RelyingParty = {
    origin: config.approvalOrigin,
    rpId: config.rpId,
    ...(config.legacyOrigin ? { legacy: config.legacyOrigin } : {}),
  };
  const journal: JournalDeps = {
    pool,
    keys: material,
    deployment,
    policyDigest: activePolicyDigest,
    onUnlinkedRecipient: invitationHook(),
    unlinkedRecipientMode: config.unlinkedRecipientMode,
  };
  const approval: ApprovalDeps = {
    pool,
    deployment,
    readers,
    rp,
    environment: config.environment,
    gas: config.gas,
    sponsorship: config.sponsorship,
  };
  const binding: BindingDeps = {
    pool,
    keys: material,
    deployment,
    tenantCommitment: (t) => new TenantKeys(material, t).commit(DOMAINS.tenant, t),
    readers,
    signer,
  };
  // DR-0021: proving non-occurrence (FAILED) needs two independent readers outside a local chain.
  const reconciler = { pool, readers, minReadersForNonOccurrence: config.environment === "local" ? 1 : 2 };
  const tg = config.telegram;
  // M05: stock gifts, when a gift vault is configured.
  const gifts = config.gifts
    ? buildGiftRuntime({
        config: config.gifts,
        pool,
        tenantId: config.tenantId,
        chain,
        rpcUrl: config.rpcPrimary,
        chainId: config.chainId,
        local: config.environment === "local",
        relayerKey: config.relayerKey,
        addresses: { entryPoint: a.entryPoint, factory: a.factory, paymaster: a.paymaster ?? a.entryPoint },
        rp: { origin: config.approvalOrigin, rpId: config.rpId },
        builderCode: config.builderCode,
        explorer: baseNetwork(config.chainId)?.explorer ?? "http://localhost",
        gas: config.gas,
        log,
      })
    : undefined;
  // M06: the Telegram gift bot posts cards, hands out claim links and delivers gift notices.
  if (gifts && config.telegram && config.gifts) {
    const tg = config.telegram;
    const giftBot = new GiftBot({
      gifts: gifts.deps,
      api: botApiGiftApi(new BotApiClient(tg.botToken, tg.apiBase)),
      botUsername: tg.botUsername,
      principalKey: config.gifts.principalKey,
      limiter: new TokenBucket(5, 5 / 60),
    });
    gifts.setNoticeSender(giftBot.handleNotice);
    gifts.telegramBot = giftBot as never;
  }
  // M08: Discord and LINE gift bots, each behind its own flag; notices go to every enabled channel.
  if (gifts && config.gifts) {
    const gc = config.giftChannels;
    const senders: ((n: GiftNotice) => Promise<void>)[] = [];
    if (gifts.telegramBot) senders.push((gifts.telegramBot as unknown as GiftBot).handleNotice);
    const channels: ChannelRouteContext = { log };
    const principalKey = config.gifts.principalKey;
    const limiter = () => new TokenBucket(5, 5 / 60);
    if (gc.discord) {
      const bot = new DiscordGiftBot({
        gifts: gifts.deps,
        api: discordRestApi(gc.discord.botToken, gc.discord.apiBase),
        principalKey,
        limiter: limiter(),
      });
      channels.discord = { publicKey: gc.discord.publicKey, bot };
      senders.push(bot.handleNotice);
    }
    if (gc.line) {
      const bot = new LineGiftBot({
        gifts: gifts.deps,
        api: lineRestApi(gc.line.accessToken, gc.line.apiBase),
        principalKey,
        limiter: limiter(),
      });
      channels.line = { channelSecret: gc.line.channelSecret, bot };
      senders.push(bot.handleNotice);
    }
    if (senders.length > 1) gifts.setNoticeSender(combineNoticeSenders(...senders));
    else if (senders.length === 1 && !gifts.telegramBot) gifts.setNoticeSender(senders[0]!);
    gifts.channels = channels;
  }
  const cp: ControlPlane = {
    payments: config.payments,
    ...(gifts ? { gifts } : {}),
    pool,
    material,
    deployment,
    approvalOrigin: config.approvalOrigin,
    journal,
    approval,
    binding,
    bindingWorker: new BindingWorker(binding, new EoaBindingRelay(relayer, a.registry)),
    submitter: { approval, relay: relayer },
    reconciler,
    actions: { approval, reconciler, relay: relayer },
    outbox: new OutboxDispatcher(pool, {
      ...(tg
        ? {
            TELEGRAM: new TelegramChannelSender({
              pool,
              keys: material,
              bot: new BotApiClient(tg.botToken, tg.apiBase),
              botUsername: tg.botUsername,
              approvalOrigin: config.approvalOrigin,
              asset: deployment.asset,
            }),
          }
        : {}),
      // TODO(M07): web-app notices (the lifted WebNoticeSender needed email and iMessage helpers that were left out).
    }),
    payLinks: { tenantId: config.tenantId },
    officialChannels: officialChannels(config),
    webWalletDailyCap: config.webWalletDailyCap,
    trustProxyHops: config.trustProxyHops,
    clientIpHeader: config.clientIpHeader,
    siteComingSoon: config.siteComingSoon,
    signIn: config.signIn,
    operatorContact: config.operatorContact ?? undefined,
    telegram: tg
      ? {
          botToken: tg.botToken,
          botUsername: tg.botUsername,
          webhookDeploymentSecret: tg.webhookSecret,
          apiBase: tg.apiBase,
          initDataMaxAgeSeconds: 3600,
        }
      : undefined,
    wallet: {
      pool,
      keys: material,
      rp,
      reader: readers[0]!,
      provisioner: new RelayerAccountProvisioner(
        relayer,
        readers[0]!,
        a.factory,
        config.sponsorship ? (a.paymaster ?? undefined) : undefined,
      ),
      network: config.environment === "base-sepolia" ? "Base Sepolia" : "Local chain",
    },
  };
  const app = buildServer(cp);

  async function preflight() {
    const checks: PreflightCheck[] = [];
    const run = async (check: string, fn: () => Promise<string | true>, required = true) => {
      try {
        const r = await fn();
        checks.push(r === true ? { check, ok: true, required } : { check, ok: false, required, detail: r });
      } catch (e) {
        checks.push({ check, ok: false, required, detail: providerErrorSummary(e) });
      }
    };
    const c0 = readers[0]!.client;
    const read = <T>(address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = []) =>
      c0.readContract({ address, abi: abi as never, functionName, args } as never) as Promise<T>;
    for (const r of readers) {
      await run(`${r.label} RPC chain id is ${config.chainId}`, async () => {
        const id = BigInt(await r.client.getChainId());
        return id === config.chainId || `reported ${id}`;
      });
    }
    const code = async (name: string, address: Address | null) => {
      if (!address) return;
      await run(`${name} has code at ${address}`, async () => {
        const c = await c0.getCode({ address });
        return (!!c && c !== "0x") || "no contract code";
      });
    };
    if (config.payments) await code("USDC", a.usdc);
    await code("EntryPoint", a.entryPoint);
    if (config.payments) {
      await code("ClaimVault", a.vault);
      await code("RecipientBindingRegistry", a.registry);
    }
    await code("PasskeyAccountFactory", a.factory);
    await code("SponsorPaymaster", a.paymaster);
    if (config.gifts) {
      const giftVault = config.gifts.vault;
      await run("gift vault has code", async () => {
        const c = await c0.getCode({ address: giftVault });
        return (!!c && c !== "0x") || `no contract code at ${giftVault}`;
      });
    }
    if (config.payments) await paymentChecks();
    async function paymentChecks() {
      // M02: the enabled asset must be a stock token: 8 decimals (02-TDD.md section 4). M03 checks every enabled asset.
      await run(`${config.assetSymbol} reports ${STOCK_DECIMALS} decimals`, async () => {
        const d = await read<number>(a.usdc, erc20Abi, "decimals");
        return BigInt(d) === STOCK_DECIMALS || `decimals() = ${d}`;
      });
      await run("ClaimVault uses this registry and this USDC", async () => {
        const [reg, asset] = await Promise.all([
          read<Address>(a.vault, ClaimVaultArtifact.abi, "bindingRegistry"),
          read<Address>(a.vault, ClaimVaultArtifact.abi, "supportedAsset"),
        ]);
        return (reg === a.registry && asset === a.usdc) || `vault registry ${reg}, asset ${asset}`;
      });
      const vaultRef = { tenantId: config.tenantId, chainId: config.chainId, vault: a.vault };
      await run("no open vault payment is left on another vault", async () => {
        // The workers and the reconciler watch only the configured vault (DR-0010 cut-over).
        const open = await openPaymentsOnOtherVaults(pool, vaultRef);
        return (
          open.length === 0 ||
          `${open.map((o) => `${o.n} open on ${o.vault}`).join(", ")}: settle or refund them on that vault first`
        );
      });
      await run("vault channels recorded for this vault are accepted onchain", async () => {
        const extra = await recordedVaultChannels(pool, vaultRef);
        const refused: string[] = [];
        for (const ch of extra) {
          const r = await vaultAcceptsChannel(c0, a.vault, ch);
          if (!r.ok) refused.push(`${ch} (${r.detail})`);
        }
        if (refused.length) return `recorded but refused onchain: ${refused.join(", ")}`;
        deployment.vaultChannelCodes.splice(0, deployment.vaultChannelCodes.length, ...vaultChannelCodes(extra));
        return true;
      });
    }
    await run("factory uses this EntryPoint", async () => {
      const ep = await read<Address>(a.factory, PasskeyAccountFactoryArtifact.abi, "entryPoint");
      return ep === a.entryPoint || `factory EntryPoint ${ep}`;
    });
    const LATEST_MIGRATION = Math.max(...loadMigrations().map((m) => m.version));
    await run("database schema is fully migrated", async () => {
      const r = await pool.query<{ v: number }>("SELECT max(version)::int AS v FROM schema_migrations");
      return r.rows[0]?.v === LATEST_MIGRATION || `at version ${r.rows[0]?.v ?? "none"}, need ${LATEST_MIGRATION}`;
    });
    await run("tenant exists and is ACTIVE", async () => {
      const r = await withAdminTx(pool, (c) =>
        c.query<{ status: string; tenant_commitment: Buffer }>(
          "SELECT status, tenant_commitment FROM tenants WHERE tenant_id = $1",
          [config.tenantId],
        ),
      );
      const row = r.rows[0];
      if (!row) return "tenant not provisioned";
      if (row.status !== "ACTIVE") return `tenant is ${row.status}`;
      if (!config.payments) return true; // D-77: no binding registry on a gifts-only server
      const onchain = await read<string>(a.registry, RecipientBindingRegistryArtifact.abi, "tenantCommitment");
      return onchain === bufToHex(row.tenant_commitment) || "registry tenant commitment differs from this tenant";
    });
    if (config.payments) await registryChecks();
    async function registryChecks() {
      await run("registry binding signer is this deployment's signer", async () => {
        const s = await read<Address>(a.registry, RecipientBindingRegistryArtifact.abi, "bindingSigner");
        return s === signer.address || `registry signer ${s}, configured ${signer.address}`;
      });
      await run("an active payment policy exists for this chain", async () => {
        const p = await withTenantTx(pool, config.tenantId, (c) => getActivePolicy(c, config.tenantId));
        return p.body.chainId === config.chainId.toString() || `policy is for chain ${p.body.chainId}`;
      });
    }
    if (config.sponsorship && a.paymaster) {
      await run("paymaster is owned by the relayer", async () => {
        const owner = await read<Address>(a.paymaster!, SponsorPaymasterArtifact.abi, "owner");
        return owner === relayer.address || `owner ${owner}; run \`pnpm ops accept-paymaster\``;
      });
      await run("paymaster has an EntryPoint deposit", async () => {
        const d = await read<bigint>(a.paymaster!, SponsorPaymasterArtifact.abi, "getDeposit");
        return d > 0n || "deposit is 0";
      });
      // DR-0020: the paymaster sponsors only operations the relayer submits, within onchain gas caps.
      await run("paymaster accepts sponsored operations only from this relayer", async () => {
        const ok = await read<boolean>(a.paymaster!, SponsorPaymasterArtifact.abi, "bundlers", [relayer.address]);
        return ok || "the relayer is not an allowed bundler: this paymaster predates DR-0020; run DeployPaymasterV2";
      });
      await run("paymaster gas caps cover the envelopes this server prepares", async () => {
        const caps = await read<SponsorGasCaps>(a.paymaster!, SponsorPaymasterArtifact.abi, "gasCaps");
        const fees =
          config.gas.mode === "CHAIN"
            ? { maxFeePerGas: config.gas.maxFeePerGasCap, maxPriorityFeePerGas: config.gas.maxPriorityFeePerGasCap }
            : { maxFeePerGas: DEFAULT_GAS.maxFeePerGas, maxPriorityFeePerGas: DEFAULT_GAS.maxPriorityFeePerGas };
        return sponsorCapsShortfall(caps, fees) ?? true;
      });
      if (config.gifts) {
        const giftVault = config.gifts.vault;
        await run("paymaster sponsors calls to the gift vault", async () => {
          const ok = await read<boolean>(a.paymaster!, SponsorPaymasterArtifact.abi, "callTargets", [giftVault]);
          return ok || "the gift vault is not a sponsored call target";
        });
      }
    }
    if (config.environment !== "local")
      await run(
        "a second RPC reader is configured",
        async () =>
          readers.length >= 2 ||
          "only BASE_RPC_URL_PRIMARY is set: a payment whose outcome is unknown stays UNKNOWN (never FAILED) until BASE_RPC_URL_SECONDARY, a different provider, is added (DR-0021)",
        false,
      );
    await run(
      "relayer has gas funds",
      async () => {
        const b = await relayer.balance();
        return b > 0n || `relayer ${relayer.address} has no native balance`;
      },
      true,
    );
    return { ok: checks.every((c) => c.ok || !c.required), checks };
  }

  function startWorkers(): () => Promise<void> {
    let stopped = false;
    let current: Promise<void> = Promise.resolve();
    let lastLifecycle = 0;
    let standbyLogged = false;
    const tick = async () => {
      // DR-0045: while another process is the sender (the old one during a deploy), this one only serves HTTP.
      if (lease && !(await lease.holdNow())) {
        if (!standbyLogged) log("sender_standby", {});
        standbyLogged = true;
        return;
      }
      standbyLogged = false;
      try {
        if (config.payments) await runWorkersOnce(cp, config.tenantId);
        else await cp.gifts?.work(); // D-77
      } catch (e) {
        // Every step ran; each failure is logged on its own (AggregateError when more than one step failed).
        const all = e instanceof AggregateError ? (e.errors as unknown[]) : [e];
        for (const one of all) log("worker_tick_failed", { error: providerErrorSummary(one) });
      }
      if (config.payments && Date.now() - lastLifecycle > 24 * 3600 * 1000) {
        try {
          log("lifecycle_jobs", { ...(await runLifecycleJobs(cp, config.tenantId)) });
          lastLifecycle = Date.now();
        } catch (e) {
          log("lifecycle_jobs_failed", { error: providerErrorSummary(e) });
        }
      }
    };
    const loop = async () => {
      while (!stopped) {
        current = tick();
        currentTick = current;
        await current;
        await new Promise((r) => setTimeout(r, config.workerIntervalMs));
      }
    };
    void loop();
    return async () => {
      stopped = true;
      await current;
    };
  }

  return {
    config,
    cp,
    app,
    relayer,
    readers,
    preflight,
    startWorkers,
    async announceSender() {
      // DR-0048: ask the process that holds the sender lease (the old one, during a deploy) to hand it over.
      await lease?.announce();
    },
    async close() {
      await app.close();
      // DR-0045: ending the lease session hands the sender role to the next process at once.
      await lease?.close();
      if (!opts.pool) await pool.end();
    },
  };
}

/**
 * DR-0030: the official Passround chat accounts, for the website (Telegram only until M08). Only channels this server
 * runs are listed, and every
 * link is built from configuration (never from a request), so the site cannot be made to point anywhere else.
 */
export function officialChannels(config: RuntimeConfig): { channel: string; url: string; handle: string }[] {
  const out: { channel: string; url: string; handle: string }[] = [];
  if (config.telegram) {
    const bot = config.telegram.botUsername;
    out.push({ channel: "TELEGRAM", url: `https://t.me/${bot}`, handle: `@${bot}` });
  }
  return out;
}
