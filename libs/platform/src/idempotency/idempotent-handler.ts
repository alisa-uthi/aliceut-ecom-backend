import { isUuid } from '@lib/shared';

import type { IProcessedEventStore } from './processed-event.types';

export type HandleOutcome = 'PROCESSED' | 'DUPLICATE';

/**
 * Wraps a consumer side effect with the dedupe template (kafka-events.md 4):
 * check -> side effect -> record. A failure rethrows and writes NO dedupe row, so a DLQ replay
 * of the same event_id is not skipped. Offset commit and DLQ routing belong to the caller.
 *
 * This is deliberately check-then-act, not an atomic claim: a claim-before-effect API would have
 * to release the claim on failure, which is the "failure writes a row" hazard the spec forbids.
 * Two concurrent deliveries of one event (same group, rebalance overlap) can therefore both run
 * the side effect once. The store's `markProcessed` is an idempotent upsert so the second record
 * is harmless, and consumers keep their own side effects idempotent where they can.
 */
export async function handleOnce(
  store: IProcessedEventStore,
  consumerGroup: string,
  eventId: string,
  sideEffect: () => Promise<void>,
): Promise<HandleOutcome> {
  if (consumerGroup.trim().length === 0) {
    throw new TypeError('consumerGroup is required.');
  }
  if (!isUuid(eventId)) {
    throw new TypeError('eventId must be a UUID: platform.processed_event.event_id is a UUID column.');
  }
  const key = { consumerGroup, eventId };
  if (await store.has(key)) {
    return 'DUPLICATE';
  }
  await sideEffect();
  await store.markProcessed(key);
  return 'PROCESSED';
}
