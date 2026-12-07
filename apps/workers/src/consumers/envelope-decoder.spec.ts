import type { SchemaRegistry } from '@kafkajs/confluent-schema-registry';

import { AvroEnvelopeDecoder } from './envelope-decoder';

const envelope = (occurredAt: string): Record<string, unknown> => ({
  event_id: '0192f0e0-0000-7000-8000-000000000001',
  event_type: 'catalog.offer.changed',
  event_version: 1,
  occurred_at: occurredAt,
  correlation_id: '0192f0e0-0000-7000-8000-000000000002',
  payload: {},
});

const decoderFor = (value: unknown): AvroEnvelopeDecoder =>
  new AvroEnvelopeDecoder({ decode: () => Promise.resolve(value) } as unknown as Pick<SchemaRegistry, 'decode'>);

describe('AvroEnvelopeDecoder', () => {
  it('should resolve an envelope whose occurred_at has milliseconds', async () => {
    const value = envelope('2026-12-07T08:29:02.123Z');
    await expect(decoderFor(value).decode(Buffer.alloc(0))).resolves.toEqual(value);
  });

  it('should reject an occurred_at without milliseconds', async () => {
    await expect(decoderFor(envelope('2026-12-07T08:29:02Z')).decode(Buffer.alloc(0))).rejects.toThrow(/occurred_at/);
  });

  it('should reject an occurred_at that is not a date', async () => {
    await expect(decoderFor(envelope('not-a-date')).decode(Buffer.alloc(0))).rejects.toThrow(/occurred_at/);
  });
});
