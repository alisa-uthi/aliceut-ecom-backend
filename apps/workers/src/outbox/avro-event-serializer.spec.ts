import type { SchemaRegistry } from '@kafkajs/confluent-schema-registry';

import type { EventEnvelope } from '@lib/contracts';
import { EventSerializationError } from '@lib/platform';

import { AvroEventSerializer, subjectForTopic } from './avro-event-serializer';

const envelope: EventEnvelope = {
  event_id: '019268ab-0000-7000-8000-000000000001',
  event_type: 'product.changed',
  event_version: 1,
  occurred_at: '2026-09-02T14:30:00.000Z',
  correlation_id: '019268ab-0000-7000-8000-0000000000aa',
  payload: { product_id: 'p-1' },
};

function fakeRegistry(overrides: { getLatestSchemaId?: jest.Mock; encode?: jest.Mock }): SchemaRegistry {
  return {
    getLatestSchemaId: overrides.getLatestSchemaId ?? jest.fn().mockResolvedValue(7),
    encode: overrides.encode ?? jest.fn().mockResolvedValue(Buffer.from('avro')),
  } as unknown as SchemaRegistry;
}

describe('subjectForTopic', () => {
  it('should name the subject <topic>-value (kafka-events.md 2)', () => {
    expect(subjectForTopic('seller.kyc.submitted')).toBe('seller.kyc.submitted-value');
  });
});

describe('AvroEventSerializer', () => {
  it('should encode the envelope with the latest schema id of the topic subject', async () => {
    const getLatestSchemaId = jest.fn().mockResolvedValue(7);
    const encode = jest.fn().mockResolvedValue(Buffer.from('avro'));
    const serializer = new AvroEventSerializer(fakeRegistry({ getLatestSchemaId, encode }));

    const bytes = await serializer.serialize('product.changed', envelope);

    expect(getLatestSchemaId).toHaveBeenCalledWith('product.changed-value');
    expect(encode).toHaveBeenCalledWith(7, envelope);
    expect(bytes.toString()).toBe('avro');
  });

  it('should look a subject up once and reuse the id', async () => {
    const getLatestSchemaId = jest.fn().mockResolvedValue(7);
    const serializer = new AvroEventSerializer(fakeRegistry({ getLatestSchemaId }));

    await serializer.serialize('product.changed', envelope);
    await serializer.serialize('product.changed', envelope);

    expect(getLatestSchemaId).toHaveBeenCalledTimes(1);
  });

  it('should fail clearly, naming the subject, when no schema is registered', async () => {
    const serializer = new AvroEventSerializer(
      fakeRegistry({ getLatestSchemaId: jest.fn().mockRejectedValue(new Error('404 Subject not found')) }),
    );

    const attempt = serializer.serialize('offer.changed', envelope);

    await expect(attempt).rejects.toBeInstanceOf(EventSerializationError);
    await expect(attempt).rejects.toThrow('offer.changed-value');
  });

  it('should not cache a failed lookup, so a schema registered later is picked up', async () => {
    const getLatestSchemaId = jest.fn().mockRejectedValueOnce(new Error('404')).mockResolvedValue(9);
    const serializer = new AvroEventSerializer(fakeRegistry({ getLatestSchemaId }));

    await expect(serializer.serialize('offer.changed', envelope)).rejects.toThrow();
    await expect(serializer.serialize('offer.changed', envelope)).resolves.toBeInstanceOf(Buffer);
  });

  it('should wrap an encode failure with the subject and event id, keeping the cause out of the message', async () => {
    const serializer = new AvroEventSerializer(
      fakeRegistry({ encode: jest.fn().mockRejectedValue(new Error('invalid value for field payload')) }),
    );

    const error = await serializer.serialize('product.changed', envelope).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EventSerializationError);
    expect((error as EventSerializationError).context).toMatchObject({
      subject: 'product.changed-value',
      eventId: envelope.event_id,
      cause: 'invalid value for field payload',
    });
    expect((error as EventSerializationError).message).not.toContain('invalid value');
  });
});
