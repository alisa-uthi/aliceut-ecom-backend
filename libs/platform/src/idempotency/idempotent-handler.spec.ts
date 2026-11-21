import { handleOnce } from './idempotent-handler';
import type { IProcessedEventStore, ProcessedEventKey } from './processed-event.types';

class InMemoryProcessedEventStore implements IProcessedEventStore {
  readonly rows = new Set<string>();

  has(key: ProcessedEventKey): Promise<boolean> {
    return Promise.resolve(this.rows.has(`${key.consumerGroup}|${key.eventId}`));
  }

  markProcessed(key: ProcessedEventKey): Promise<void> {
    this.rows.add(`${key.consumerGroup}|${key.eventId}`);
    return Promise.resolve();
  }
}

describe('handleOnce', () => {
  it('should run the side effect once when the same event_id is replayed (US-P-13 contract)', async () => {
    const store = new InMemoryProcessedEventStore();
    const sideEffect = jest.fn().mockResolvedValue(undefined);

    const first = await handleOnce(store, 'notification.order-summary', 'evt-123', sideEffect);
    const replay = await handleOnce(store, 'notification.order-summary', 'evt-123', sideEffect);

    expect(first).toBe('PROCESSED');
    expect(replay).toBe('DUPLICATE');
    expect(sideEffect).toHaveBeenCalledTimes(1);
  });

  it('should dedupe per consumer group, not globally', async () => {
    const store = new InMemoryProcessedEventStore();
    const sideEffect = jest.fn().mockResolvedValue(undefined);

    await handleOnce(store, 'group-a', 'evt-1', sideEffect);
    await handleOnce(store, 'group-b', 'evt-1', sideEffect);

    expect(sideEffect).toHaveBeenCalledTimes(2);
  });

  it('should write no dedupe row on failure so a DLQ replay is not skipped', async () => {
    const store = new InMemoryProcessedEventStore();
    const failing = jest.fn().mockRejectedValue(new Error('smtp down'));
    const fixed = jest.fn().mockResolvedValue(undefined);

    await expect(handleOnce(store, 'g', 'evt-9', failing)).rejects.toThrow('smtp down');
    expect(store.rows.size).toBe(0);

    await expect(handleOnce(store, 'g', 'evt-9', fixed)).resolves.toBe('PROCESSED');
    expect(fixed).toHaveBeenCalledTimes(1);
  });
});
