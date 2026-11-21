import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import type { IProcessedEventStore, ProcessedEventKey } from './processed-event.types';

/** The only outcome ever recorded: a failure writes no dedupe row (kafka-events.md 4). */
export const PROCESSED_OUTCOME_OK = 'OK';

/**
 * `platform.processed_event` adapter (US-P-13). `consumer_group + event_id` is the primary key,
 * so `markProcessed` is an idempotent upsert: two deliveries of one event that both passed
 * `has()` cannot make the loser fail with a unique violation after its side effect already ran.
 */
@Injectable()
export class ProcessedEventTypeOrmStore implements IProcessedEventStore {
  constructor(private readonly dataSource: DataSource) {}

  async has(key: ProcessedEventKey): Promise<boolean> {
    const rows = await this.dataSource.query<unknown[]>(
      'SELECT 1 FROM platform.processed_event WHERE consumer_group = $1 AND event_id = $2',
      [key.consumerGroup, key.eventId],
    );
    return rows.length > 0;
  }

  async markProcessed(key: ProcessedEventKey): Promise<void> {
    await this.dataSource.query(
      `INSERT INTO platform.processed_event (consumer_group, event_id, processed_at, outcome)
       VALUES ($1, $2, now(), $3)
       ON CONFLICT (consumer_group, event_id) DO NOTHING`,
      [key.consumerGroup, key.eventId, PROCESSED_OUTCOME_OK],
    );
  }
}
