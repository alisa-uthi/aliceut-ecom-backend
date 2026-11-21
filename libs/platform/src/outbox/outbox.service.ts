import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { buildOutboxRecord } from './outbox-record.factory';
import type { DomainEvent, IOutboxService, OutboxRecord, TransactionHandle } from './outbox.types';
import { OutboxTransactionRequiredError } from '../errors/platform-errors';

const INSERT_OUTBOX_EVENT = `
  INSERT INTO platform.outbox_event
    (id, aggregate_type, aggregate_id, topic, key, event_type, event_version, payload,
     correlation_id, occurred_at, publication_status, attempt_count, created_at, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10,
          $11::platform.outbox_publication_status, $12, $13, $14)`;

/**
 * Transactional outbox writer (US-P-10, backend-module-architecture 6). It appends inside the
 * CALLER's transaction: the caller passes the EntityManager of its own `DataSource.transaction`,
 * so the outbox row commits or rolls back with the domain change. There is no variant that opens
 * its own transaction; an append with no open transaction is refused rather than auto-committed.
 *
 * Tier 3 module, no entity class: the insert names every NOT NULL column explicitly.
 */
@Injectable()
export class OutboxService implements IOutboxService {
  async append(event: DomainEvent, tx: TransactionHandle): Promise<OutboxRecord> {
    const manager = requireOpenTransaction(tx);
    const row = buildOutboxRecord(event);
    await manager.query(INSERT_OUTBOX_EVENT, [
      row.id,
      row.aggregate_type,
      row.aggregate_id,
      row.topic,
      row.key,
      row.event_type,
      row.event_version,
      JSON.stringify(row.payload),
      row.correlation_id,
      row.occurred_at,
      row.publication_status,
      row.attempt_count,
      row.created_at,
      row.updated_at,
    ]);
    return row;
  }
}

function requireOpenTransaction(tx: TransactionHandle): EntityManager {
  if (!(tx instanceof EntityManager)) {
    throw new OutboxTransactionRequiredError('tx is not a TypeORM EntityManager');
  }
  if (!tx.queryRunner?.isTransactionActive) {
    throw new OutboxTransactionRequiredError('the EntityManager has no active transaction');
  }
  return tx;
}
