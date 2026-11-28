// Control-plane wiring: every service the HTTP surface and workers use, built from one config.
import type pg from "pg";
import type { Channel, DeploymentConfig, JournalDeps, KeyMaterial } from "@passround/domain";
import { withAdminTx } from "@passround/domain";
import type { ApprovalDeps, BindingDeps, BindingWorker, WalletDeps } from "@passround/policy";
import type { ActionDeps, OutboxDispatcher, ReconcilerDeps, SubmitterDeps } from "@passround/reconciliation";
import type { Address } from "viem";

/**
 * Text channels that are configured. Empty in M00: Discord, Slack and LINE adapters return in M08
 * (after the S7 platform-policy check), each with its webhook secrets and its sending client.
 */
export type TextChannelsConfig = Record<string, never>;

export interface TelegramConfig {
  botToken: string;
  botUsername: string;
  /** Deployment secret from which each adapter's webhook secret token is derived. */
  webhookDeploymentSecret: string;
  apiBase: string;
  initDataMaxAgeSeconds: number;
  /** Commands per minute per chat member (abuse control). Default 10. */
  commandsPerMinute?: number;
}

export interface ControlPlane {
  /** D-77: false on a gifts-only server; the old payment routes are not served. */
  payments?: boolean;
  pool: pg.Pool;
  material: KeyMaterial;
  deployment: DeploymentConfig & { entryPoint: Address; paymaster?: Address };
  approvalOrigin: string;
  journal: JournalDeps;
  approval: ApprovalDeps;
  binding: BindingDeps;
  bindingWorker: BindingWorker;
  submitter: SubmitterDeps;
  reconciler: ReconcilerDeps;
  actions: ActionDeps;
  outbox: OutboxDispatcher;
  telegram?: TelegramConfig;
  /** DR-0013 public pay pages (`/@name`): the tenant they belong to and an optional WhatsApp number to link. */
  payLinks?: { tenantId: string; whatsappNumber?: string };
  /** DR-0031: website wallets allowed in any 24 hours (0 or unset turns website creation off). */
  webWalletDailyCap?: number;
  /** Audit run-2 F-24 */
  trustProxyHops?: number;
  /** Audit run-2 F-24 follow-up */
  clientIpHeader?: string | null;
  /** DR-0049: the website shows "Coming soon" to signed-out visitors. */
  siteComingSoon?: boolean;
  /** DR-0060: website sign-in with a linked chat account or an email code (unset: passkey only). */
  signIn?: import("./sign-in.ts").SignInConfig;
  /** DR-0030: the official chat accounts the website links to, in display order (only live channels). */
  officialChannels?: { channel: string; url: string; handle: string }[];
  /** DR-0016 public contact for the privacy, terms and data-deletion pages. */
  operatorContact?: string;
  /** Passkey wallet onboarding (testnet path). Absent: wallet routes answer 503. */
  wallet?: WalletDeps & {
    /** Shown to users, e.g. "Base Sepolia". */
    network: string;
    /** Optional funding hint shown on the wallet page (testnet faucet). */
    faucetHint?: string;
  };
  /** Stock gifts (M05): routes and one worker tick. Absent when GIFT_VAULT_ADDRESS is not set. */
  gifts?: import("./gift-runtime.ts").GiftRuntime;
}

export interface AdapterRoute {
  tenantId: string;
  channel: Channel;
  status: string;
}

/** Resolves the tenant that owns an adapter account (routing only; all later work runs under RLS). */
export async function routeAdapter(pool: pg.Pool, adapterAccountId: string): Promise<AdapterRoute | null> {
  if (!/^[0-9a-f-]{36}$/i.test(adapterAccountId)) return null;
  return withAdminTx(pool, async (c) => {
    const r = await c.query<{ tenant_id: string; channel: Channel; status: string }>(
      "SELECT tenant_id, channel, status FROM adapter_accounts WHERE adapter_account_id = $1",
      [adapterAccountId],
    );
    const row = r.rows[0];
    return row ? { tenantId: row.tenant_id, channel: row.channel, status: row.status } : null;
  });
}
