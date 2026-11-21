import { handleOnce } from './idempotent-handler';
import type { IProcessedEventStore, ProcessedEventKey } from './processed-event.types';

const EVENT_ID = '019268ab-0000-7000-8000-000000000123';
const OTHER_ID = '019268ab-0000-7000-8000-000000000124';

/** Models `INSERT ... ON CONFLICT DO NOTHING`: recording twice is harmless. */
class InMemoryProcessedEventStore implements IProcessedEventStore {
  readonly rows = new Set<string>();
  markCalls = 0;

  has(key: ProcessedEventKey): Promise<boolean> {
    return Promise.resolve(this.rows.has(`${key.consumerGroup}|${key.eventId}`));
  }

  markProcessed(key: ProcessedEventKey): Promise<void> {
    this.markCalls += 1;
    this.rows.add(`${key.consumerGroup}|${key.eventId}`);
    return Promise.resolve();
  }
}

describe('handleOnce', () => {
  it('should run the side effect once when the same event_id is replayed (US-P-13 contract)', async () => {
    const store = new InMemoryProcessedEventStore();
    const sideEffect = jest.fn().mockResolvedValue(undefined);

    const first = await handleOnce(store, 'notification.order-summary', EVENT_ID, sideEffect);
    const replay = await handleOnce(store, 'notification.order-summary', EVENT_ID, sideEffect);

    expect(first).toBe('PROCESSED');
    expect(replay).toBe('DUPLICATE');
    expect(sideEffect).toHaveBeenCalledTimes(1);
  });

  it('should dedupe per consumer group, not globally', async () => {
    const store = new InMemoryProcessedEventStore();
    const sideEffect = jest.fn().mockResolvedValue(undefined);

    await handleOnce(store, 'group-a', EVENT_ID, sideEffect);
    await handleOnce(store, 'group-b', EVENT_ID, sideEffect);

    expect(sideEffect).toHaveBeenCalledTimes(2);
  });

  it('should write no dedupe row on failure so a DLQ replay is not skipped', async () => {
    const store = new InMemoryProcessedEventStore();
    const failing = jest.fn().mockRejectedValue(new Error('smtp down'));
    const fixed = jest.fn().mockResolvedValue(undefined);

    await expect(handleOnce(store, 'g', OTHER_ID, failing)).rejects.toThrow('smtp down');
    expect(store.rows.size).toBe(0);

    await expect(handleOnce(store, 'g', OTHER_ID, fixed)).resolves.toBe('PROCESSED');
    expect(fixed).toHaveBeenCalledTimes(1);
  });

  it('should tolerate two concurrent deliveries recording the same event', async () => {
    const store = new InMemoryProcessedEventStore();
    const sideEffect = jest.fn().mockResolvedValue(undefined);

    const outcomes = await Promise.all([
      handleOnce(store, 'g', EVENT_ID, sideEffect),
      handleOnce(store, 'g', EVENT_ID, sideEffect),
    ]);

    // Both passed has() before either recorded, so both ran: check-then-act, documented.
    expect(outcomes).toEqual(['PROCESSED', 'PROCESSED']);
    expect(store.markCalls).toBe(2);
    expect(store.rows.size).toBe(1);
  });

  it.each(['evt-123', '', 'not-a-uuid'])('should reject the non-UUID event id %p', async (eventId) => {
    const sideEffect = jest.fn();

    await expect(handleOnce(new InMemoryProcessedEventStore(), 'g', eventId, sideEffect)).rejects.toThrow('eventId');
    expect(sideEffect).not.toHaveBeenCalled();
  });

  it('should reject a blank consumer group', async () => {
    await expect(handleOnce(new InMemoryProcessedEventStore(), '  ', EVENT_ID, jest.fn())).rejects.toThrow('consumerGroup');
  });
});
