/**
 * What the relay (apps/workers) may do to platform.outbox_event. The relay holds no SQL: only
 * `platform` touches platform.* tables (sole-writer), so the claim, the status updates and the
 * backlog read all live behind this port.
 */
export interface ClaimedOutboxRow {
  id: string;
  /** Kafka partition key: the aggregate id as text. */
  key: string;
  topic: string;
  event_type: string;
  event_version: number;
  payload: unknown;
  correlation_id: string;
  occurred_at: Date;
  attempt_count: number;
  /** Milliseconds since the row last changed (updated_at), by the database clock; drives backoff. */
  idle_ms: number;
}

/** A claimed batch. Every call is a guarded UPDATE: it only ever touches a row still PENDING. */
export interface OutboxClaim {
  readonly rows: readonly ClaimedOutboxRow[];
  /** PENDING -> PUBLISHED. False when the row was not PENDING (never republished, never rewritten). */
  markPublished(id: string): Promise<boolean>;
  /** Records one failed attempt; `terminal` moves the row to FAILED, otherwise it stays PENDING. */
  recordFailure(id: string, attemptCount: number, terminal: boolean): Promise<boolean>;
}

export type ClaimResult<T> = { acquired: false } | { acquired: true; result: T };

export interface OutboxBacklog {
  pendingCount: number;
  failedCount: number;
  /** Age of the oldest PENDING row, 0 when none. The relay-lag signal. */
  oldestPendingAgeMs: number;
}

export interface IOutboxRelayStore {
  /**
   * Takes the single-publisher advisory lock, then claims up to `limit` oldest PENDING rows with
   * FOR UPDATE SKIP LOCKED inside one transaction and runs `fn`. Resolves -> commit; rejects (or
   * the connection dies) -> rollback, every row stays PENDING. `{ acquired: false }` when another
   * relay holds the lock.
   */
  claimBatch<T>(limit: number, fn: (claim: OutboxClaim) => Promise<T>): Promise<ClaimResult<T>>;
  backlog(): Promise<OutboxBacklog>;
}

export const OUTBOX_RELAY_STORE = Symbol('IOutboxRelayStore');
