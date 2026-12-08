/**
 * What the relay (apps/outbox-relay) may do to platform.outbox_event. The relay holds no SQL: only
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
}

/** Retry backoff the claim query applies, so rows still backing off never occupy a claim slot. */
export interface BackoffPolicy {
  baseMs: number;
  maxMs: number;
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
  /** Capped at BACKLOG_COUNT_CAP; read together with `pendingCountCapped`. */
  pendingCount: number;
  /** True when there are MORE pending rows than `pendingCount` shows ("100000+"). */
  pendingCountCapped: boolean;
  failedCount: number;
  failedCountCapped: boolean;
  /** Age of the oldest PENDING row, 0 when none and never negative. The relay-lag signal. */
  oldestPendingAgeMs: number;
  /** Age since the oldest FAILED row failed, 0 when none and never negative. */
  oldestFailedAgeMs: number;
}

export interface IOutboxRelayStore {
  /**
   * Takes the single-publisher advisory lock (transaction scoped), then claims up to `limit`
   * claimable PENDING rows with FOR UPDATE SKIP LOCKED and runs `fn`, all in one transaction.
   * Claimable means: not in retry backoff, and no earlier row of the same partition key is FAILED
   * or in backoff (a failed row blocks its key until re-driven, so nothing overtakes it).
   * Resolves -> commit; rejects (or the connection dies) -> rollback, every row stays PENDING.
   * `{ acquired: false }` when another relay holds the lock.
   */
  claimBatch<T>(limit: number, backoff: BackoffPolicy, fn: (claim: OutboxClaim) => Promise<T>): Promise<ClaimResult<T>>;
  backlog(): Promise<OutboxBacklog>;
}

export const OUTBOX_RELAY_STORE = Symbol('IOutboxRelayStore');
