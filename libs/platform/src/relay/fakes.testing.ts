/**
 * Test doubles for the relay ports. Test support only: not imported by any production file.
 */
import type { EventEnvelope } from '@lib/contracts';

import type { EventPublisher, OutboundMessage } from './event-publisher.port';
import type { EventSerializer } from './outbox-relay.ports';
import type {
  BackoffPolicy,
  ClaimedOutboxRow,
  ClaimResult,
  IOutboxRelayStore,
  OutboxBacklog,
  OutboxClaim,
} from '../outbox/outbox-relay.types';


export type FakeStatus = 'PENDING' | 'PUBLISHED' | 'FAILED';

export interface FakeRow extends ClaimedOutboxRow {
  status: FakeStatus;
  /** Stand-in for now() - updated_at of a retry row; only read when attempt_count > 0. */
  idle_ms: number;
}

export function fakeRow(n: number, overrides: Partial<FakeRow> = {}): FakeRow {
  const id = `019268ab-0000-7000-8000-${String(n).padStart(12, '0')}`;
  return {
    id,
    key: `019268ab-0000-7000-8000-9${String(n).padStart(11, '0')}`,
    topic: 'product.changed',
    event_type: 'product.changed',
    event_version: 1,
    payload: { n },
    correlation_id: '019268ab-0000-7000-8000-0000000000aa',
    occurred_at: new Date('2026-09-02T14:30:00.000Z'),
    attempt_count: 0,
    idle_ms: 1_000_000,
    status: 'PENDING',
    ...overrides,
  };
}

/**
 * In-memory IOutboxRelayStore with the contract of the TypeORM adapter: claimable rows only (not
 * in backoff, and not behind a FAILED or backing-off row of the same key), guarded status updates,
 * one claim = one transaction (a throwing callback restores every status), and a single-publisher
 * lock that `holdLock` simulates another relay owning.
 */
export class FakeRelayStore implements IOutboxRelayStore {
  holdLock = false;
  claimCalls = 0;
  /** markPublished throws for these ids, as a lost DB connection would. */
  failMarkFor = new Set<string>();

  constructor(readonly rows: FakeRow[]) {}

  async claimBatch<T>(limit: number, backoff: BackoffPolicy, fn: (claim: OutboxClaim) => Promise<T>): Promise<ClaimResult<T>> {
    this.claimCalls += 1;
    if (this.holdLock) {
      return { acquired: false };
    }
    const before = this.rows.map((r) => ({ ...r }));
    const delay = (r: FakeRow): number =>
      r.attempt_count > 0 ? Math.min(backoff.maxMs, backoff.baseMs * 2 ** Math.min(r.attempt_count - 1, 30)) : 0;
    const backingOff = (r: FakeRow): boolean => r.attempt_count > 0 && r.idle_ms < delay(r);
    const claimable = this.rows.filter((r, index) => {
      if (r.status !== 'PENDING' || backingOff(r)) {
        return false;
      }
      return !this.rows
        .slice(0, index)
        .some((b) => b.key === r.key && b.status !== 'PUBLISHED' && (b.status === 'FAILED' || backingOff(b)));
    });
    const claimed = claimable.slice(0, limit);
    const claim: OutboxClaim = {
      rows: claimed.map((r) => ({ ...r })),
      markPublished: (id) => {
        if (this.failMarkFor.has(id)) {
          return Promise.reject(new Error('connection to server was lost'));
        }
        const row = this.rows.find((r) => r.id === id && r.status === 'PENDING');
        if (row) {
          row.status = 'PUBLISHED';
          row.attempt_count += 1;
        }
        return Promise.resolve(row !== undefined);
      },
      recordFailure: (id, attemptCount, terminal) => {
        const row = this.rows.find((r) => r.id === id && r.status === 'PENDING');
        if (row) {
          row.attempt_count = attemptCount;
          row.status = terminal ? 'FAILED' : 'PENDING';
          row.idle_ms = 0;
        }
        return Promise.resolve(row !== undefined);
      },
    };
    try {
      return { acquired: true, result: await fn(claim) };
    } catch (error) {
      this.rows.splice(0, this.rows.length, ...before); // rollback
      throw error;
    }
  }

  backlog(): Promise<OutboxBacklog> {
    return Promise.resolve({
      pendingCount: this.rows.filter((r) => r.status === 'PENDING').length,
      pendingCountCapped: false,
      failedCount: this.rows.filter((r) => r.status === 'FAILED').length,
      failedCountCapped: false,
      oldestPendingAgeMs: 0,
      oldestFailedAgeMs: 0,
    });
  }
}

export class FakeSerializer implements EventSerializer {
  readonly seen: Array<{ topic: string; envelope: EventEnvelope }> = [];
  /** event ids whose serialisation rejects with this error. */
  failFor = new Map<string, Error>();

  serialize(topic: string, envelope: EventEnvelope): Promise<Buffer> {
    this.seen.push({ topic, envelope });
    const failure = this.failFor.get(envelope.event_id);
    if (failure) {
      return Promise.reject(failure);
    }
    return Promise.resolve(Buffer.from(JSON.stringify(envelope)));
  }
}

export class FakePublisher implements EventPublisher {
  readonly sent: OutboundMessage[] = [];
  closed = false;
  closeError: Error | undefined;
  closeNeverResolves = false;
  /** event ids whose publish rejects with this error. */
  failFor = new Map<string, Error>();
  /** Runs before each send; a throw simulates a crash at that point. */
  beforeSend: ((message: OutboundMessage, count: number) => Promise<void> | void) | undefined;

  async publish(message: OutboundMessage): Promise<void> {
    const envelope = JSON.parse(message.value.toString('utf8')) as EventEnvelope;
    const failure = this.failFor.get(envelope.event_id);
    if (failure) {
      throw failure;
    }
    await this.beforeSend?.(message, this.sent.length + 1);
    this.sent.push(message);
  }

  close(): Promise<void> {
    this.closed = true;
    if (this.closeNeverResolves) {
      return new Promise<void>(() => undefined);
    }
    return this.closeError ? Promise.reject(this.closeError) : Promise.resolve();
  }

  /** event_ids in send order, decoded from the fake wire format. */
  eventIds(): string[] {
    return this.sent.map((m) => (JSON.parse(m.value.toString('utf8')) as EventEnvelope).event_id);
  }
}

/** A failure the relay must treat as infrastructure (broker unreachable). */
export function brokerDown(): Error {
  return Object.assign(new Error('connect ECONNREFUSED'), { name: 'KafkaJSConnectionError', code: 'ECONNREFUSED' });
}

/** A failure the relay must treat as one bad row. */
export function badPayload(): Error {
  return new Error('payload does not fit the schema');
}
