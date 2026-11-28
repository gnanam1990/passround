// DR-0045: one sender per relayer key. A host that deploys without downtime (Render) starts the new process
// before it stops the old one, so for a short time two processes hold the relayer key. Two senders can pick the
// same nonce: one send is then refused, or its outcome becomes UNKNOWN (never a second payment, INV-06, but a
// stuck action). The sender holds a PostgreSQL session advisory lock for the relayer address on a connection of
// its own; PostgreSQL drops the lock when that connection ends, including when the process dies.
//
// DR-0048: a deploy hands over at once. The new process announces itself with pg_notify; the sender stops starting
// worker ticks, lets the current tick finish, stops new sends, lets the send in flight finish, and only then ends its
// lease session. It then keeps away from the lease for a while, so the new process takes it; if the new process
// never does (it failed to start), the old one becomes the sender again after that pause.
import { randomUUID } from "node:crypto";
import pg from "pg";

export interface SenderLeaseOptions {
  /** How long a send waits for the lease before it is refused (not broadcast). Default 30 s. */
  waitMs?: number;
  /** Pause between attempts while another process holds the lease. Default 500 ms. */
  retryMs?: number;
  /** Called when this process becomes, or stops being, the sender. */
  onChange?: (held: boolean) => void;
  /** DR-0048: how long a process that handed the lease over keeps away from it. Default 60 s. */
  holdoffMs?: number;
  /** DR-0048: resolves when the worker tick in progress has finished (no new tick starts work meanwhile). */
  drainWorkers?: () => Promise<void>;
  /** DR-0048: resolves when the send in progress has finished (new sends are refused meanwhile). */
  drainSends?: () => Promise<void>;
  /** DR-0048: called when another process asked for the lease and this one handed it over. */
  onHandover?: (info: { from: string; drainedMs: number }) => void;
}

export class SenderLeaseUnavailableError extends Error {}

export class SenderLease {
  private client: pg.Client | null = null;
  private held = false;
  private epoch = 0;
  private closed = false;
  private pending: Promise<boolean> | null = null;
  /** DR-0048: this process's id in announcements, so it ignores its own. */
  readonly instanceId = randomUUID();
  /** DR-0048: no new worker tick starts work (set first when handing over). */
  private retiring = false;
  /** DR-0048: no new send passes the gate (set once the worker tick has finished). */
  private yielding = false;
  private holdoffUntil = 0;
  private handover: Promise<void> | null = null;

  constructor(
    private readonly databaseUrl: string,
    private readonly relayerAddress: string,
    private readonly opts: SenderLeaseOptions = {},
  ) {}

  /** The lock key: one per relayer address, so different keys never wait on each other. */
  private get name(): string {
    return `passround/relayer-sender/${this.relayerAddress.toLowerCase()}`;
  }

  /** DR-0048: the notification channel for this relayer key (a plain identifier, so it needs no quoting). */
  private get channel(): string {
    return `passround_sender_${this.relayerAddress.toLowerCase().replace(/^0x/, "")}`;
  }

  private inHoldoff(): boolean {
    return Date.now() < this.holdoffUntil;
  }

  private lost(): void {
    const was = this.held;
    this.held = false;
    const c = this.client;
    this.client = null;
    if (c) void c.end().catch(() => undefined);
    if (was) this.opts.onChange?.(false);
  }

  /** One attempt: true when this process is the sender after it (it may already have been). */
  private attempt(): Promise<boolean> {
    // One attempt at a time, so two callers never open two connections.
    this.pending ??= this.attemptOnce().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private async attemptOnce(): Promise<boolean> {
    if (this.closed || this.yielding || this.inHoldoff()) return false;
    try {
      if (this.held && this.client) {
        // The lock lives as long as this session; a round trip proves the session is still there.
        await this.client.query("SELECT 1");
        return true;
      }
      if (!this.client) {
        const c = new pg.Client({ connectionString: this.databaseUrl });
        c.on("error", () => this.lost());
        c.on("end", () => {
          if (this.client === c) this.lost();
        });
        c.on("notification", (n) => {
          if (n.channel === this.channel && n.payload && n.payload !== this.instanceId) void this.handOver(n.payload);
        });
        await c.connect();
        await c.query(`LISTEN ${this.channel}`);
        this.client = c;
      }
      const r = await this.client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [
        this.name,
      ]);
      if (r.rows[0]?.ok) {
        this.held = true;
        this.epoch += 1;
        this.opts.onChange?.(true);
        return true;
      }
      return false;
    } catch {
      this.lost();
      return false;
    }
  }

  /** True when this process is the sender now; tries once to become it. For the worker loop. */
  async holdNow(): Promise<boolean> {
    if (this.retiring) return false;
    return this.attempt();
  }

  /**
   * Resolves with the current sender turn while this process is the sender, waiting up to `waitMs` for the
   * process that holds the lease to stop. Rejects when it does not become the sender in time.
   */
  async ensure(): Promise<number> {
    const deadline = Date.now() + (this.opts.waitMs ?? 30_000);
    for (;;) {
      if (await this.attempt()) return this.epoch;
      // DR-0048: a process that is handing over, or has just handed over, refuses at once (nothing is broadcast).
      if (this.closed || this.yielding || this.inHoldoff() || Date.now() >= deadline)
        throw new SenderLeaseUnavailableError("another process is the sender for this relayer key");
      await new Promise((r) => setTimeout(r, this.opts.retryMs ?? 500));
    }
  }

  get isHeld(): boolean {
    return this.held;
  }

  /**
   * DR-0048: tells the process that holds the lease for this relayer key to hand it over to this one. Called by a
   * newly started server; the sender drains and lets go, and this process then takes the lease on its next attempt.
   */
  async announce(): Promise<void> {
    const c = new pg.Client({ connectionString: this.databaseUrl });
    try {
      await c.connect();
      await c.query("SELECT pg_notify($1, $2)", [this.channel, this.instanceId]);
    } finally {
      await c.end().catch(() => undefined);
    }
  }

  /** DR-0048: hands the lease over after the work in progress has finished. One hand-over at a time. */
  handOver(from: string): Promise<void> {
    this.handover ??= this.handOverOnce(from).finally(() => {
      this.handover = null;
    });
    return this.handover;
  }

  private async handOverOnce(from: string): Promise<void> {
    if (this.closed) return;
    const started = Date.now();
    const holdoff = this.opts.holdoffMs ?? 60_000;
    if (!this.held) {
      // Not the sender: just keep away, so the new process takes the lease rather than this one.
      this.holdoffUntil = started + holdoff;
      return;
    }
    // 1. No new worker tick starts work; the one in progress finishes, with its sends still allowed.
    this.retiring = true;
    try {
      await this.opts.drainWorkers?.();
      // 2. No new send passes the gate; the send in progress (a request's, say) finishes.
      this.yielding = true;
      await this.opts.drainSends?.();
    } finally {
      // 3. Only now end the session, which releases the lock; then keep away for a while.
      this.holdoffUntil = Date.now() + holdoff;
      const c = this.client;
      const was = this.held;
      this.client = null;
      this.held = false;
      if (c) await c.end().catch(() => undefined);
      if (was) this.opts.onChange?.(false);
      this.retiring = false;
      this.yielding = false;
    }
    this.opts.onHandover?.({ from, drainedMs: Date.now() - started });
  }

  /** Gives the lease up (shutdown). Closing the session releases the lock. */
  async close(): Promise<void> {
    this.closed = true;
    const c = this.client;
    const was = this.held;
    this.client = null;
    this.held = false;
    if (c) await c.end().catch(() => undefined);
    if (was) this.opts.onChange?.(false);
  }
}
