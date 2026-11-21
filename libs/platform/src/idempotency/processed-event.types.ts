/**
 * Consumer dedupe contract (kafka-events.md 4, US-P-13). Types and a pure wrapper only; the
 * `platform.processed_event` adapter arrives with the migrations.
 */
export interface ProcessedEventKey {
  consumerGroup: string;
  eventId: string;
}

export interface IProcessedEventStore {
  has(key: ProcessedEventKey): Promise<boolean>;
  /** Records outcome 'OK'. Called on the success path only, never on failure. */
  markProcessed(key: ProcessedEventKey): Promise<void>;
}

export const PROCESSED_EVENT_STORE = Symbol('IProcessedEventStore');
