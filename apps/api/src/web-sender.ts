// DR-0024: the website's sending identity for a wallet. Shared by "Send" on /me and the DR-0066 checkout, so both
// start payments the same way: one WEB draft, approved only by the wallet's passkey on the approval page.
import { ALIAS_PREFIX, CHANNEL_CODES, registerParty, resolveAlias, TenantKeys, withTenantTx } from "@passround/domain";
import type { Address } from "viem";
import type { ControlPlane } from "./controlplane.ts";

export interface WebSenders {
  keys(): TenantKeys;
  /** The opaque sender id of a wallet on the web channel (never the address itself in aliases or links). */
  platformId(account: string): string;
  /** The website's adapter account, or null when it is not provisioned. */
  adapter(): Promise<string | null>;
  /** The web sender identity of this wallet, created on first use. The passkey sign-in proved the wallet. */
  ensure(account: Address): Promise<string>;
}

export function webSenders(cp: ControlPlane, tenantId: string): WebSenders {
  const keys = () => new TenantKeys(cp.material, tenantId);
  const platformId = (account: string) =>
    `${ALIAS_PREFIX.WEB}_${keys().commit("Passround.ChannelSender.v1", CHANNEL_CODES.WEB, account).slice(2, 34)}`;
  return {
    keys,
    platformId,
    adapter: () =>
      withTenantTx(cp.pool, tenantId, async (c) => {
        const r = await c.query<{ adapter_account_id: string }>(
          `SELECT adapter_account_id FROM adapter_accounts
           WHERE tenant_id = $1 AND channel = 'WEB' AND status = 'ACTIVE' ORDER BY created_at LIMIT 1`,
          [tenantId],
        );
        return r.rows[0]?.adapter_account_id ?? null;
      }),
    ensure: async (account) => {
      const id = platformId(account);
      const alias = `${ALIAS_PREFIX.WEB}:id:${id}`;
      await withTenantTx(cp.pool, tenantId, async (c) => {
        const party = await resolveAlias(c, keys(), alias);
        if (!party)
          await registerParty(c, keys(), alias, {
            status: "ACTIVE",
            wallet: account,
            reason: "web dashboard sender, proven by the wallet passkey (DR-0024)",
          });
      });
      return id;
    },
  };
}
