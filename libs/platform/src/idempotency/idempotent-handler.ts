import type { IProcessedEventStore } from './processed-event.types';

export type HandleOutcome = 'PROCESSED' | 'DUPLICATE';

/**
 * Wraps a consumer side effect with the dedupe template (kafka-events.md 4):
 * check -> side effect -> record. A failure rethrows and writes NO dedupe row, so a DLQ replay
 * of the same event_id is not skipped. Offset commit and DLQ routing belong to the caller.
 *
 * Note: with a store that is not transactional with the side effect, a crash between the side
 * effect and `markProcessed` re-runs the side effect (at-least-once), which is why consumers
 * must keep their own side effects idempotent where they can.
 */
export async function handleOnce(
  store: IProcessedEventStore,
  consumerGroup: string,
  eventId: string,
  sideEffect: () => Promise<void>,
): Promise<HandleOutcome> {
  const key = { consumerGroup, eventId };
  if (await store.has(key)) {
    return 'DUPLICATE';
  }
  await sideEffect();
  await store.markProcessed(key);
  return 'PROCESSED';
}
