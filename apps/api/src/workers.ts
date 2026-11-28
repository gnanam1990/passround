// Background worker tick: binding journal, funding reconciliation, expiry refresh, action recovery
// and outbox delivery. Each step is independently restart-safe; none of them ever resubmits money.
// Each step also runs even when an earlier one failed: one stuck record must not stop refunds, action
// recovery or message delivery. The failures are raised together at the end of the tick.
import { bufToHex, withTenantTx } from "@passround/domain";
import {
  expireActions,
  reconcileAction,
  reconcileAll,
  recoverExpiredActions,
  recoverExpiredSubmissions,
  refreshExpiry,
} from "@passround/reconciliation";
import type { ControlPlane } from "./controlplane.ts";

export async function runWorkersOnce(cp: ControlPlane, tenantId: string): Promise<void> {
  const errors: unknown[] = [];
  const step = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      errors.push(e);
    }
  };
  /** Runs fn for every row; one failing row does not skip the rest. */
  const each = async <T>(rows: T[], fn: (row: T) => Promise<unknown>) => {
    for (const r of rows) await step(() => fn(r));
  };

  // Binding updates: submit READY ones, recover dead leases, reconcile in-flight ones.
  await step(() => cp.bindingWorker.recoverExpiredLeases(tenantId));
  await step(async () => {
    while (await cp.bindingWorker.submitNext(tenantId)) {
      /* drain READY updates */
    }
  });
  await step(async () => {
    const pending = await withTenantTx(cp.pool, tenantId, (c) =>
      c.query<{ update_id: string }>(
        "SELECT update_id FROM binding_updates WHERE tenant_id = $1 AND state IN ('SUBMITTED','UNKNOWN')",
        [tenantId],
      ),
    );
    await each(pending.rows, (r) => cp.bindingWorker.reconcile(tenantId, r.update_id));
  });

  await step(() => recoverExpiredSubmissions(cp.pool, tenantId));
  await step(() => reconcileAll(cp.reconciler, tenantId));

  await step(() => recoverExpiredActions(cp.actions, tenantId));
  await step(() => expireActions(cp.actions, tenantId));
  await step(async () => {
    const actions = await withTenantTx(cp.pool, tenantId, (c) =>
      c.query<{ action_id: string }>(
        "SELECT action_id FROM economic_actions WHERE tenant_id = $1 AND state IN ('SUBMITTED','UNKNOWN')",
        [tenantId],
      ),
    );
    await each(actions.rows, (a) => reconcileAction(cp.actions, tenantId, a.action_id));
  });

  await step(async () => {
    const held = await withTenantTx(cp.pool, tenantId, (c) =>
      c.query<{ intent_id: Buffer }>(
        "SELECT intent_id FROM payment_intents WHERE tenant_id = $1 AND state IN ('CLAIMABLE', 'RESERVED', 'RELEASABLE')",
        [tenantId],
      ),
    );
    await each(held.rows, (r) => refreshExpiry(cp.reconciler, tenantId, bufToHex(r.intent_id)));
  });

  await step(async () => {
    for (let i = 0; i < 20; i++) {
      const t = await cp.outbox.dispatchDue(tenantId, 200);
      if (t.delivered + t.failed + t.dead + t.unknown === 0) break;
    }
  });

  if (errors.length === 1) throw errors[0];
  if (cp.gifts) await step(() => cp.gifts!.work()); // M05: reconcile gifts, expiry refunds, notices, purge
  if (errors.length > 1) throw new AggregateError(errors, `${errors.length} worker steps failed`);
}
