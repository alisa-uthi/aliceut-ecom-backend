/**
 * Test doubles for the relay ports. Test support only: not imported by any production file.
 */
import type { EventEnvelope } from '@lib/contracts';
import type { ClaimedOutboxRow, ClaimResult, IOutboxRelayStore, OutboxBacklog, OutboxClaim } from '@lib/platform';

import type { EventPublisher, EventSerializer, OutboundMessage } from './outbox-relay.ports';

export type FakeStatus = 'PENDING' | 'PUBLISHED' | 'FAILED';

export interface FakeRow extends ClaimedOutboxRow {
  status: FakeStatus;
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
 * In-memory IOutboxRelayStore with the same contract as the TypeORM adapter: guarded status
 * updates, one claim = one transaction (a throwing callback restores every status), and a
 * single-publisher lock that `holdLock` simulates another relay owning.
 */
export class FakeRelayStore implements IOutboxRelayStore {
  holdLock = false;
  /** markPublished throws for these ids, as a lost DB connection would. */
  failMarkFor = new Set<string>();
  claimCalls = 0;

  constructor(readonly rows: FakeRow[]) {}

  async claimBatch<T>(limit: number, fn: (claim: OutboxClaim) => Promise<T>): Promise<ClaimResult<T>> {
    this.claimCalls += 1;
    if (this.holdLock) {
      return { acquired: false };
    }
    const before = this.rows.map((r) => ({ ...r }));
    const claimed = this.rows.filter((r) => r.status === 'PENDING').slice(0, limit);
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
      failedCount: this.rows.filter((r) => r.status === 'FAILED').length,
      oldestPendingAgeMs: 0,
    });
  }
}

export class FakeSerializer implements EventSerializer {
  readonly seen: Array<{ topic: string; envelope: EventEnvelope }> = [];
  failFor = new Set<string>();

  serialize(topic: string, envelope: EventEnvelope): Promise<Buffer> {
    this.seen.push({ topic, envelope });
    if (this.failFor.has(envelope.event_id)) {
      return Promise.reject(new Error(`no schema for ${topic}-value`));
    }
    return Promise.resolve(Buffer.from(JSON.stringify(envelope)));
  }
}

export class FakePublisher implements EventPublisher {
  readonly sent: OutboundMessage[] = [];
  closed = false;
  failFor = new Set<string>();
  /** Runs before each send; a throw simulates a crash at that point. */
  beforeSend: ((message: OutboundMessage, count: number) => Promise<void> | void) | undefined;

  async publish(message: OutboundMessage): Promise<void> {
    const envelope = JSON.parse(message.value.toString('utf8')) as EventEnvelope;
    if (this.failFor.has(envelope.event_id)) {
      throw new Error('broker unavailable');
    }
    await this.beforeSend?.(message, this.sent.length + 1);
    this.sent.push(message);
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }

  /** event_ids in send order, decoded from the fake wire format. */
  eventIds(): string[] {
    return this.sent.map((m) => (JSON.parse(m.value.toString('utf8')) as EventEnvelope).event_id);
  }
}
