import type { SchemaRegistry } from '@kafkajs/confluent-schema-registry';

import type { EventEnvelope } from '@lib/contracts';
import { EventInfrastructureError, EventSerializationError } from '@lib/platform';

import {
  AvroEventSerializer,
  SCHEMA_ID_TTL_MS,
  SCHEMA_NEGATIVE_TTL_MS,
  subjectForTopic,
} from './avro-event-serializer';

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

  it('should fail as infrastructure, naming the subject, when no schema is registered (schema-init not run yet)', async () => {
    const serializer = new AvroEventSerializer(
      fakeRegistry({ getLatestSchemaId: jest.fn().mockRejectedValue(new Error('404 Subject not found')) }),
    );

    const attempt = serializer.serialize('offer.changed', envelope);

    await expect(attempt).rejects.toBeInstanceOf(EventInfrastructureError);
    await expect(attempt).rejects.toThrow('offer.changed-value');
  });

  it('should remember a failed lookup for 30 s, then ask the registry again, and pick up a schema registered meanwhile', async () => {
    let now = 1_000_000;
    const getLatestSchemaId = jest.fn().mockRejectedValueOnce(new Error('404')).mockResolvedValue(9);
    const serializer = new AvroEventSerializer(fakeRegistry({ getLatestSchemaId }), () => now);

    await expect(serializer.serialize('offer.changed', envelope)).rejects.toBeInstanceOf(EventInfrastructureError);
    await expect(serializer.serialize('offer.changed', envelope)).rejects.toBeInstanceOf(EventInfrastructureError);
    expect(getLatestSchemaId).toHaveBeenCalledTimes(1); // negative cache: no second round trip

    now += SCHEMA_NEGATIVE_TTL_MS + 1;
    await expect(serializer.serialize('offer.changed', envelope)).resolves.toBeInstanceOf(Buffer);
    expect(getLatestSchemaId).toHaveBeenCalledTimes(2);
  });

  it('should re-resolve a schema id after the 10 minute TTL', async () => {
    let now = 1_000_000;
    const getLatestSchemaId = jest.fn().mockResolvedValueOnce(7).mockResolvedValueOnce(8);
    const encode = jest.fn().mockResolvedValue(Buffer.from('avro'));
    const serializer = new AvroEventSerializer(fakeRegistry({ getLatestSchemaId, encode }), () => now);

    await serializer.serialize('product.changed', envelope);
    now += SCHEMA_ID_TTL_MS - 1;
    await serializer.serialize('product.changed', envelope);
    expect(getLatestSchemaId).toHaveBeenCalledTimes(1);

    now += 2;
    await serializer.serialize('product.changed', envelope);
    expect(getLatestSchemaId).toHaveBeenCalledTimes(2);
    expect(encode).toHaveBeenLastCalledWith(8, envelope);
  });

  it('should classify an encode failure caused by an unreachable registry as infrastructure', async () => {
    const down = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const serializer = new AvroEventSerializer(fakeRegistry({ encode: jest.fn().mockRejectedValue(down) }));

    await expect(serializer.serialize('product.changed', envelope)).rejects.toBeInstanceOf(EventInfrastructureError);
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
