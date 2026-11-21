import { DataSource } from 'typeorm';


import { handleOnce } from './idempotent-handler';
import { PROCESSED_OUTCOME_OK, ProcessedEventTypeOrmStore } from './processed-event.typeorm-store';
import { startTestDatabase, type TestDatabase } from '../../../../tools/test-db';

jest.setTimeout(180_000);

const EVENT_ID = '019268ab-0000-7000-8000-000000000123';
const OTHER_EVENT_ID = '019268ab-0000-7000-8000-000000000124';

describe('ProcessedEventTypeOrmStore (real Postgres, real migrations)', () => {
  let db: TestDatabase;
  let dataSource: DataSource;
  let store: ProcessedEventTypeOrmStore;

  beforeAll(async () => {
    db = await startTestDatabase();
    dataSource = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
    store = new ProcessedEventTypeOrmStore(dataSource);
  });

  afterAll(async () => {
    await dataSource.destroy();
    await db.stop();
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE platform.processed_event');
  });

  const rows = (): Promise<Array<{ consumer_group: string; event_id: string; outcome: string; processed_at: Date }>> =>
    dataSource.query('SELECT * FROM platform.processed_event ORDER BY consumer_group, event_id');

  it('should report an unseen event as not processed', async () => {
    await expect(store.has({ consumerGroup: 'g', eventId: EVENT_ID })).resolves.toBe(false);
  });

  it("should record the key with outcome 'OK' and a processed_at", async () => {
    await store.markProcessed({ consumerGroup: 'notification.order-summary', eventId: EVENT_ID });

    const [row] = await rows();
    expect(row).toMatchObject({ consumer_group: 'notification.order-summary', event_id: EVENT_ID, outcome: PROCESSED_OUTCOME_OK });
    expect(row?.processed_at).toBeInstanceOf(Date);
    await expect(store.has({ consumerGroup: 'notification.order-summary', eventId: EVENT_ID })).resolves.toBe(true);
  });

  it('should dedupe per consumer group: the same event is unseen by another group', async () => {
    await store.markProcessed({ consumerGroup: 'group-a', eventId: EVENT_ID });

    await expect(store.has({ consumerGroup: 'group-b', eventId: EVENT_ID })).resolves.toBe(false);
  });

  it('should upsert idempotently: recording twice is harmless and keeps the first row', async () => {
    await store.markProcessed({ consumerGroup: 'g', eventId: EVENT_ID });
    const [first] = await rows();

    await expect(store.markProcessed({ consumerGroup: 'g', eventId: EVENT_ID })).resolves.toBeUndefined();

    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]?.processed_at).toEqual(first?.processed_at);
  });

  it('should survive many concurrent recordings of one key without a unique violation', async () => {
    await expect(
      Promise.all(Array.from({ length: 20 }, () => store.markProcessed({ consumerGroup: 'g', eventId: EVENT_ID }))),
    ).resolves.toHaveLength(20);

    expect(await rows()).toHaveLength(1);
  });

  it('should reject a non-UUID event id at the database, not silently store it', async () => {
    await expect(store.markProcessed({ consumerGroup: 'g', eventId: 'evt-123' })).rejects.toThrow(/uuid/i);
  });

  describe('contract: same event replayed twice => one side effect (US-P-13)', () => {
    it('should run the side effect once across two deliveries of one event_id', async () => {
      const sideEffect = jest.fn().mockResolvedValue(undefined);

      const first = await handleOnce(store, 'notification.order-summary', EVENT_ID, sideEffect);
      const replay = await handleOnce(store, 'notification.order-summary', EVENT_ID, sideEffect);

      expect(first).toBe('PROCESSED');
      expect(replay).toBe('DUPLICATE');
      expect(sideEffect).toHaveBeenCalledTimes(1);
      expect(await rows()).toHaveLength(1);
    });

    it('should still run once per distinct event and once per distinct consumer group', async () => {
      const sideEffect = jest.fn().mockResolvedValue(undefined);

      await handleOnce(store, 'g1', EVENT_ID, sideEffect);
      await handleOnce(store, 'g1', OTHER_EVENT_ID, sideEffect);
      await handleOnce(store, 'g2', EVENT_ID, sideEffect);
      await handleOnce(store, 'g1', EVENT_ID, sideEffect);

      expect(sideEffect).toHaveBeenCalledTimes(3);
    });

    it('should write no dedupe row when the side effect fails, so the DLQ replay runs it', async () => {
      const failing = jest.fn().mockRejectedValue(new Error('smtp down'));
      await expect(handleOnce(store, 'g', EVENT_ID, failing)).rejects.toThrow('smtp down');
      expect(await rows()).toHaveLength(0);

      const fixed = jest.fn().mockResolvedValue(undefined);
      await expect(handleOnce(store, 'g', EVENT_ID, fixed)).resolves.toBe('PROCESSED');
      expect(fixed).toHaveBeenCalledTimes(1);
    });

    it('should record the row only after the side effect completed', async () => {
      let rowsDuringEffect = -1;

      await handleOnce(store, 'g', EVENT_ID, async () => {
        rowsDuringEffect = (await rows()).length;
      });

      expect(rowsDuringEffect).toBe(0);
      expect(await rows()).toHaveLength(1);
    });
  });
});
