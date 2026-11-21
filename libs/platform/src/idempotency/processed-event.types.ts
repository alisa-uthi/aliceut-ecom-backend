/**
 * Consumer dedupe contract (kafka-events.md 4, US-P-13). Types and a pure wrapper only; the
 * `platform.processed_event` adapter arrives with the migrations.
 */
export interface ProcessedEventKey {
  consumerGroup: string;
  /** A UUID: `platform.processed_event (consumer_group, event_id)` is the primary key. */
  eventId: string;
}

export interface IProcessedEventStore {
  has(key: ProcessedEventKey): Promise<boolean>;
  /**
   * Records outcome 'OK'. Called on the success path only, never on failure.
   *
   * MUST be an idempotent upsert (`INSERT ... ON CONFLICT (consumer_group, event_id) DO NOTHING`):
   * two deliveries of one event can both pass `has()` before either records, and the loser must
   * not fail with a unique violation after its side effect already ran.
   */
  markProcessed(key: ProcessedEventKey): Promise<void>;
}

export const PROCESSED_EVENT_STORE = Symbol('IProcessedEventStore');
