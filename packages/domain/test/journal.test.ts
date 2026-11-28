// T-013 (dedupe across concurrency and restart), INV-01, INV-12 (append-only, guarded transitions),
// FR-07 journal, crash before/after commit, same semantic payment through two channels.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../../infra/db/testdb.ts";
import {
  acceptChannelCommand,
  changeRecipientMapping,
  getIntent,
  getIntentEvents,
  hexToBuf,
  INTENT_STATES,
  TRANSITIONS,
  transitionIntent,
  withTenantTx,
  type ChannelCommand,
  type IntentRecord,
} from "../src/index.ts";
import { payCommand, RECIPIENT_WALLET, setupTenant, type Fixture } from "./helpers.ts";

let db: TestDatabase;
let fx: Fixture;

beforeAll(async () => {
  db = await createTestDatabase();
  fx = await setupTenant(db.pool);
});
afterAll(() => db.drop());

const count = async (sql: string, params: unknown[] = []) => Number((await db.pool.query(sql, params)).rows[0].count);

function runCrashWorker(cmd: ChannelCommand, crashAt: "before-commit" | "after-commit") {
  const input = Buffer.from(
    JSON.stringify({
      url: db.url,
      material: {
        kek: fx.material.kek.toString("base64"),
        commitmentKey: fx.material.commitmentKey.toString("base64"),
      },
      cmd,
    }),
  ).toString("base64");
  return spawnSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "fixtures", "crash-worker.ts")], {
    env: { ...process.env, CRASH_INPUT: input, CRASH_AT: crashAt },
    encoding: "utf8",
    timeout: 60_000,
  });
}

describe("FR-01 canonical intent creation", () => {
  it("creates one immutable DRAFT revision with integer minor units and an event-backed outbox projection", async () => {
    const r = await acceptChannelCommand(fx.deps, payCommand(fx, { sourceEventId: "create-1" }));
    expect(r.kind).toBe("ACCEPTED");
    const intent = (r as { intent: IntentRecord }).intent;
    expect(intent.intentId).toBe(intent.operationDigest);
    expect(intent.state).toBe("DRAFT");
    expect(intent.rowVersion).toBe(1);
    expect(intent.terms.amount).toBe(5_000_000n);
    expect(intent.terms.recipient).toBe(RECIPIENT_WALLET);
    expect(intent.mode).toBe("DIRECT");
    const events = await withTenantTx(db.pool, fx.tenantId, (c) => getIntentEvents(c, fx.tenantId, intent.intentId));
    expect(events.map((e) => e.eventType)).toEqual(["INTENT_CREATED"]);
    const outbox = await db.pool.query("SELECT payload FROM outbox_messages WHERE intent_id = $1", [
      hexToBuf(intent.intentId),
    ]);
    expect(outbox.rows).toHaveLength(1);
    expect(outbox.rows[0].payload).toMatchObject({ state: "DRAFT", amountMinor: "5000000", eventSequence: 1 });
  });

  it("never stores raw conversation, message, sender or alias identifiers in plaintext", async () => {
    const raw = ["chat-555", "msg-77", "tg:id:1001", "tg:@bob", "Dinner reimbursement", "update-9001"];
    const tables = (await db.pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).rows.map(
      (r) => r.tablename as string,
    );
    for (const t of tables) {
      const dump = (await db.pool.query(`SELECT coalesce(json_agg(x)::text, '') AS j FROM ${t} x`)).rows[0].j as string;
      for (const s of raw) {
        expect(dump.includes(s), `${s} found in ${t}`).toBe(false);
        expect(dump.includes(Buffer.from(s).toString("hex")), `${s} (hex) found in ${t}`).toBe(false);
      }
    }
  });
});

describe("T-013 deduplicate repeated channel delivery", () => {
  it("collapses 25 concurrent identical Telegram deliveries into one intent and keeps every observation", async () => {
    const cmd = payCommand(fx, { sourceEventId: "concurrent-tg" });
    const results = await Promise.all(Array.from({ length: 25 }, () => acceptChannelCommand(fx.deps, cmd)));
    const accepted = results.filter((r) => r.kind === "ACCEPTED");
    const dups = results.filter((r) => r.kind === "DUPLICATE");
    expect(accepted).toHaveLength(1);
    expect(dups).toHaveLength(24);
    const id = (accepted[0] as { intent: IntentRecord }).intent.intentId;
    for (const d of dups) expect((d as { intent: IntentRecord }).intent.intentId).toBe(id);
    expect(await count("SELECT count(*) FROM payment_intents WHERE intent_id = $1", [hexToBuf(id)])).toBe(1);
    expect(await count("SELECT count(*) FROM outbox_messages WHERE intent_id = $1", [hexToBuf(id)])).toBe(1);
    const obs = await db.pool.query(
      `SELECT duplicate, count(*)::int AS n FROM channel_event_observations o
       JOIN channel_events e USING (tenant_id, adapter_account_id, source_event_id_hash)
       WHERE e.intent_id = $1 GROUP BY duplicate ORDER BY duplicate`,
      [hexToBuf(id)],
    );
    expect(obs.rows).toEqual([
      { duplicate: false, n: 1 },
      { duplicate: true, n: 24 },
    ]);
  });

  it("collapses concurrent duplicate iMessage callbacks racing duplicate Telegram updates", async () => {
    const tg = payCommand(fx, { sourceEventId: "race-tg" });
    const im = payCommand(fx, {
      sourceEventId: "race-im",
      adapterAccountId: fx.imessage,
      channel: "IMESSAGE",
      conversationRef: "im-thread-1",
    });
    const results = await Promise.all(
      [...Array(8)].flatMap(() => [acceptChannelCommand(fx.deps, tg), acceptChannelCommand(fx.deps, im)]),
    );
    expect(results.filter((r) => r.kind === "ACCEPTED")).toHaveLength(2);
    expect(results.filter((r) => r.kind === "DUPLICATE")).toHaveLength(14);
  });

  it("sequential redelivery returns the existing intent without a new approval or attempt", async () => {
    const cmd = payCommand(fx, { sourceEventId: "seq-1" });
    const a = await acceptChannelCommand(fx.deps, cmd);
    const b = await acceptChannelCommand(fx.deps, cmd);
    expect(a.kind).toBe("ACCEPTED");
    expect(b.kind).toBe("DUPLICATE");
    const id = (a as { intent: IntentRecord }).intent.intentId;
    expect(await count("SELECT count(*) FROM submission_attempts WHERE intent_id = $1", [hexToBuf(id)])).toBe(0);
    expect(await count("SELECT count(*) FROM intent_events WHERE intent_id = $1", [hexToBuf(id)])).toBe(1);
  });

  it("worker killed after COMMIT but before responding: redelivery after restart resolves to the committed intent", async () => {
    const cmd = payCommand(fx, { sourceEventId: "crash-after-commit" });
    const child = runCrashWorker(cmd, "after-commit");
    expect(child.stdout).not.toContain("RESPONDED");
    expect(child.signal ?? child.status).not.toBe(0);
    const before = await count("SELECT count(*) FROM payment_intents");
    const again = await acceptChannelCommand(fx.deps, cmd);
    expect(again.kind).toBe("DUPLICATE");
    expect(await count("SELECT count(*) FROM payment_intents")).toBe(before);
  });

  it("worker killed inside the open transaction: nothing persists and redelivery creates exactly one intent", async () => {
    const cmd = payCommand(fx, { sourceEventId: "crash-before-commit" });
    const before = await count("SELECT count(*) FROM payment_intents");
    const child = runCrashWorker(cmd, "before-commit");
    expect(child.stdout).not.toContain("RESPONDED");
    expect(await count("SELECT count(*) FROM payment_intents")).toBe(before);
    expect(await count("SELECT count(*) FROM channel_events WHERE command = 'PAY'")).toBeGreaterThan(0);
    const again = await acceptChannelCommand(fx.deps, cmd);
    expect(again.kind).toBe("ACCEPTED");
    expect(await count("SELECT count(*) FROM payment_intents")).toBe(before + 1);
  });
});

describe("same semantic payment through two channels", () => {
  it("produces two distinct operation identities and flags the second as a possible duplicate", async () => {
    const tg = await acceptChannelCommand(
      fx.deps,
      payCommand(fx, { sourceEventId: "sem-tg" }, { purpose: "Rent split" }),
    );
    const im = await acceptChannelCommand(
      fx.deps,
      payCommand(
        fx,
        { sourceEventId: "sem-im", adapterAccountId: fx.imessage, channel: "IMESSAGE", conversationRef: "im-thread-2" },
        { purpose: "Rent split" },
      ),
    );
    const a = (tg as { intent: IntentRecord }).intent;
    const b = (im as { intent: IntentRecord }).intent;
    expect(a.intentId).not.toBe(b.intentId);
    expect(a.semanticFingerprint).toBe(b.semanticFingerprint);
    expect(b.possibleDuplicateOf).toBe(a.intentId);
  });
});

describe("INV-12 append-only history and guarded transitions", () => {
  let intent: IntentRecord;
  beforeAll(async () => {
    intent = (
      (await acceptChannelCommand(fx.deps, payCommand(fx, { sourceEventId: "inv12" }))) as { intent: IntentRecord }
    ).intent;
  });

  it("allows only edges in the state table, in code and in the database", async () => {
    await expect(
      withTenantTx(db.pool, fx.tenantId, (c) =>
        transitionIntent(c, fx.tenantId, intent.intentId, { to: "CONFIRMED", eventType: "X", actor: "test" }),
      ),
    ).rejects.toThrow(/illegal intent transition DRAFT -> CONFIRMED/);
    // Bypass the application: the trigger still refuses.
    await expect(
      db.pool.query(
        `BEGIN; INSERT INTO intent_events (tenant_id, intent_id, event_sequence, event_type, from_state, to_state, actor)
         VALUES ('${fx.tenantId}', '\\x${intent.intentId.slice(2)}', 2, 'X', 'DRAFT', 'CONFIRMED', 'x');
         UPDATE payment_intents SET state = 'CONFIRMED', row_version = 2 WHERE intent_id = '\\x${intent.intentId.slice(2)}'; COMMIT;`,
      ),
    ).rejects.toThrow(/illegal intent transition/);
    await db.pool.query("ROLLBACK").catch(() => {});
  });

  it("refuses a state change without a backing event at commit", async () => {
    const c = await db.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("UPDATE payment_intents SET state = 'APPROVAL_REQUIRED', row_version = 2 WHERE intent_id = $1", [
        hexToBuf(intent.intentId),
      ]);
      await expect(c.query("COMMIT")).rejects.toThrow(/has no backing event/);
    } finally {
      c.release();
    }
  });

  it("refuses edits to immutable identity columns, deletes, and history rewrites", async () => {
    const id = hexToBuf(intent.intentId);
    await expect(
      db.pool.query("UPDATE payment_intents SET amount_minor = 1, row_version = row_version + 1 WHERE intent_id = $1", [
        id,
      ]),
    ).rejects.toThrow(/identity columns are immutable/);
    await expect(db.pool.query("DELETE FROM payment_intents WHERE intent_id = $1", [id])).rejects.toThrow(
      /never deleted/,
    );
    await expect(db.pool.query("UPDATE intent_events SET actor = 'x' WHERE intent_id = $1", [id])).rejects.toThrow(
      /append-only/,
    );
    await expect(db.pool.query("DELETE FROM intent_events WHERE intent_id = $1", [id])).rejects.toThrow(/append-only/);
    await expect(db.pool.query("DELETE FROM channel_event_observations")).rejects.toThrow(/append-only/);
    await expect(db.pool.query("UPDATE recipient_mapping_versions SET reason = 'x'")).rejects.toThrow(/append-only/);
  });

  it("records corrections as new events and keeps the full chronology", async () => {
    const final = await withTenantTx(db.pool, fx.tenantId, async (c) => {
      await transitionIntent(c, fx.tenantId, intent.intentId, {
        to: "APPROVAL_REQUIRED",
        eventType: "POLICY_EVALUATED",
        actor: "policy",
      });
      return transitionIntent(c, fx.tenantId, intent.intentId, {
        to: "REJECTED",
        eventType: "USER_REJECTED",
        actor: "user",
        reasonCode: "USER_CANCELLED_DRAFT",
      });
    });
    expect(final.rowVersion).toBe(3);
    const events = await withTenantTx(db.pool, fx.tenantId, (c) => getIntentEvents(c, fx.tenantId, intent.intentId));
    expect(events.map((e) => [e.eventSequence, e.fromState, e.toState])).toEqual([
      [1, null, "DRAFT"],
      [2, "DRAFT", "APPROVAL_REQUIRED"],
      [3, "APPROVAL_REQUIRED", "REJECTED"],
    ]);
  });

  it("the SQL transition table equals the TypeScript state machine", async () => {
    const rows = (await db.pool.query("SELECT from_state, to_state FROM intent_state_transitions")).rows;
    const sql = new Set(rows.map((r) => `${r.from_state}>${r.to_state}`));
    const ts = new Set(INTENT_STATES.flatMap((s) => TRANSITIONS[s].map((t) => `${s}>${t}`)));
    expect(sql).toEqual(ts);
  });

  it("serializes concurrent transitions: exactly one wins, the other sees a version conflict or illegal edge", async () => {
    const r = (await acceptChannelCommand(fx.deps, payCommand(fx, { sourceEventId: "race-transition" }))) as {
      intent: IntentRecord;
    };
    const attempt = () =>
      withTenantTx(db.pool, fx.tenantId, (c) =>
        transitionIntent(c, fx.tenantId, r.intent.intentId, {
          to: "APPROVAL_REQUIRED",
          eventType: "POLICY_EVALUATED",
          actor: "policy",
          expectedVersion: 1,
        }),
      ).then(
        () => "ok",
        (e: Error) => e.message,
      );
    const outcomes = await Promise.all([attempt(), attempt(), attempt(), attempt()]);
    expect(outcomes.filter((o) => o === "ok")).toHaveLength(1);
  });
});

describe("INV-11 mapping change invalidates unexecuted approvals", () => {
  it("rejects AUTHORIZED and DRAFT intents bound to the old version; executed intents are untouched", async () => {
    const authorized = (
      (await acceptChannelCommand(fx.deps, payCommand(fx, { sourceEventId: "map-auth" }))) as { intent: IntentRecord }
    ).intent;
    const draft = (
      (await acceptChannelCommand(fx.deps, payCommand(fx, { sourceEventId: "map-draft" }))) as { intent: IntentRecord }
    ).intent;
    const executing = (
      (await acceptChannelCommand(fx.deps, payCommand(fx, { sourceEventId: "map-exec" }))) as {
        intent: IntentRecord;
      }
    ).intent;
    await withTenantTx(db.pool, fx.tenantId, async (c) => {
      for (const i of [authorized, executing]) {
        await transitionIntent(c, fx.tenantId, i.intentId, {
          to: "APPROVAL_REQUIRED",
          eventType: "POLICY_EVALUATED",
          actor: "policy",
        });
        await transitionIntent(c, fx.tenantId, i.intentId, {
          to: "AUTHORIZED",
          eventType: "APPROVAL_VERIFIED",
          actor: "approval",
        });
      }
      await transitionIntent(c, fx.tenantId, executing.intentId, {
        to: "SUBMITTING",
        eventType: "SUBMISSION_STARTED",
        actor: "submitter",
      });
    });
    const change = await changeRecipientMapping(db.pool, fx.material, fx.tenantId, fx.recipientMappingId, {
      status: "ACTIVE",
      wallet: "0x5555555555555555555555555555555555555555",
      reason: "recipient rotated wallet",
      expectedVersion: 1n,
    });
    expect(change.mapping.version).toBe(2n);
    expect(change.invalidatedIntentIds).toEqual(expect.arrayContaining([authorized.intentId, draft.intentId]));
    expect(change.invalidatedIntentIds).not.toContain(executing.intentId);
    const states = await withTenantTx(db.pool, fx.tenantId, async (c) => ({
      a: (await getIntent(c, fx.tenantId, authorized.intentId))!.state,
      d: (await getIntent(c, fx.tenantId, draft.intentId))!.state,
      e: (await getIntent(c, fx.tenantId, executing.intentId))!.state,
      reason: (await getIntentEvents(c, fx.tenantId, authorized.intentId)).at(-1)!.reasonCode,
    }));
    expect(states).toEqual({ a: "REJECTED", d: "REJECTED", e: "SUBMITTING", reason: "APPROVAL_SNAPSHOT_STALE" });

    // A new request now binds the new version and wallet, producing a new digest.
    const fresh = (
      (await acceptChannelCommand(fx.deps, payCommand(fx, { sourceEventId: "map-fresh" }))) as { intent: IntentRecord }
    ).intent;
    expect(fresh.terms.recipientMappingVersion).toBe(2n);
    expect(fresh.terms.recipient).toBe("0x5555555555555555555555555555555555555555");
  });

  it("rejects a mapping change against a stale expected version", async () => {
    await expect(
      changeRecipientMapping(db.pool, fx.material, fx.tenantId, fx.recipientMappingId, {
        status: "REVOKED",
        reason: "stale writer",
        expectedVersion: 1n,
      }),
    ).rejects.toThrow(/expected 1/);
  });
});
