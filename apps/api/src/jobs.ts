// Scheduled privacy-lifecycle jobs (NFR-08, M08). Run daily per tenant. Every job is idempotent, writes
// an append-only lifecycle event, and never touches financial evidence: intents, intent events,
// commitments, approvals, chain observations, economic actions and audit rows are retained.
import { RETENTION_POLICY, retentionPurge, withTenantTx } from "@passround/domain";
import type { ControlPlane } from "./controlplane.ts";
import { pruneNoticeTargets } from "./sign-in.ts";

export interface LifecycleReport {
  identitiesPurged: number;
  sessionsRevoked: number;
  invitationsExpired: number;
  challengesPruned: number;
  /**
   * DR-0060: website sessions ended or expired over 30 days ago, used sign-in states and codes, and sign-in notice
   * targets of apps no longer linked (or unused for 180 days).
   */
  webSignInPruned: number;
}

export async function runLifecycleJobs(
  cp: Pick<ControlPlane, "pool">,
  tenantId: string,
  now = new Date(),
): Promise<LifecycleReport> {
  const cutoff = new Date(now.getTime() - RETENTION_POLICY.conversationAndMessageDays * 86_400_000);
  const identitiesPurged = await retentionPurge(cp.pool, tenantId, cutoff, "system:lifecycle-job");
  const { sessionsRevoked, invitationsExpired, challengesPruned, webSignInPruned } = await withTenantTx(
    cp.pool,
    tenantId,
    async (c) => {
      const s = await c.query(
        "UPDATE operator_sessions SET revoked = true WHERE tenant_id = $1 AND NOT revoked AND expires_at < $2",
        [tenantId, now],
      );
      const i = await c.query(
        "UPDATE recipient_invitations SET state = 'EXPIRED', updated_at = now() WHERE tenant_id = $1 AND state = 'OPEN' AND expires_at < $2",
        [tenantId, now],
      );
      // Used-challenge digests are only needed until the challenge itself would have expired.
      const u = await c.query("DELETE FROM used_challenges WHERE expires_at < $1", [now]);
      const counts = {
        sessionsRevoked: s.rowCount ?? 0,
        invitationsExpired: i.rowCount ?? 0,
        challengesPruned: u.rowCount ?? 0,
        webSignInPruned:
          ((
            await c.query(
              `DELETE FROM web_sessions WHERE tenant_id = $1
                AND coalesce(revoked_at, expires_at) < $2::timestamptz - interval '30 days'`,
              [tenantId, now],
            )
          ).rowCount ?? 0) +
          ((await c.query("DELETE FROM web_sign_in_states WHERE tenant_id = $1 AND expires_at < $2", [tenantId, now]))
            .rowCount ?? 0) +
          ((await c.query("DELETE FROM email_codes WHERE tenant_id = $1 AND expires_at < $2", [tenantId, now]))
            .rowCount ?? 0) +
          // Security scan F21/F23: daily counters are only needed for a day.
          ((
            await c.query(
              "DELETE FROM email_code_issues WHERE tenant_id = $1 AND window_start < $2::timestamptz - interval '2 days'",
              [tenantId, now],
            )
          ).rowCount ?? 0) +
          ((
            await c.query(
              "DELETE FROM web_wallet_attempts WHERE tenant_id = $1 AND created_at < $2::timestamptz - interval '2 days'",
              [tenantId, now],
            )
          ).rowCount ?? 0) +
          (await pruneNoticeTargets(c, tenantId)),
      };
      await c.query(
        "INSERT INTO lifecycle_events (tenant_id, action, detail, actor) VALUES ($1, 'RETENTION_PURGE', $2, 'system:lifecycle-job')",
        [tenantId, JSON.stringify({ job: "session-and-invitation-expiry", at: now.toISOString(), ...counts })],
      );
      return counts;
    },
  );
  return { identitiesPurged, sessionsRevoked, invitationsExpired, challengesPruned, webSignInPruned };
}
