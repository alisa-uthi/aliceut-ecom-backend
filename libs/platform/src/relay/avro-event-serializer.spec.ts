import type { SchemaRegistry } from '@kafkajs/confluent-schema-registry';

import type { EventEnvelope } from '@lib/contracts';

import {
  AvroEventSerializer,
  SCHEMA_ID_TTL_MS,
  SCHEMA_NEGATIVE_TTL_MS,
  subjectForTopic,
} from './avro-event-serializer';
import { EventInfrastructureError, EventSchemaMissingError, EventSerializationError } from '../errors/platform-errors';


const envelope: EventEnvelope = {
  event_id: '019268ab-0000-7000-8000-000000000001',
  event_type: 'product.changed',
  event_version: 1,
  occurred_at: '2026-09-02T14:30:00.000Z',
  correlation_id: '019268ab-0000-7000-8000-0000000000aa',
  payload: { product_id: 'p-1' },
};

/** What @kafkajs/confluent-schema-registry throws for an HTTP error: a ResponseError carrying the status. */
function responseError(status: number): Error {
  return Object.assign(new Error(`Confluent_Schema_Registry - Error, status ${status}`), { name: 'ResponseError', status });
}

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

  it('should fail as a MISSING SCHEMA of the topic, naming it, on a registry 404 (schema-init not run yet)', async () => {
    const serializer = new AvroEventSerializer(fakeRegistry({ getLatestSchemaId: jest.fn().mockRejectedValue(responseError(404)) }));

    const attempt = serializer.serialize('offer.changed', envelope);

    await expect(attempt).rejects.toBeInstanceOf(EventSchemaMissingError);
    await expect(attempt).rejects.toMatchObject({ topic: 'offer.changed' });
    await expect(attempt).rejects.toThrow('offer.changed-value');
  });

  it.each([
    ['a registry 500', responseError(500)],
    ['a registry 503', responseError(503)],
    ['a refused connection', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })],
    ['a timeout', Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })],
    ['fetch failed', new TypeError('fetch failed')],
  ])('should fail as INFRASTRUCTURE, not as a missing schema, on %s', async (_label, failure) => {
    const serializer = new AvroEventSerializer(fakeRegistry({ getLatestSchemaId: jest.fn().mockRejectedValue(failure) }));

    const attempt = serializer.serialize('offer.changed', envelope);

    await expect(attempt).rejects.toBeInstanceOf(EventInfrastructureError);
    await expect(attempt).rejects.not.toBeInstanceOf(EventSchemaMissingError);
  });

  it('should treat an unrecognised lookup failure as infrastructure, the safe side that keeps the attempts', async () => {
    const serializer = new AvroEventSerializer(fakeRegistry({ getLatestSchemaId: jest.fn().mockRejectedValue(new Error('???')) }));

    await expect(serializer.serialize('offer.changed', envelope)).rejects.toBeInstanceOf(EventInfrastructureError);
  });

  it('should remember a failed lookup for 30 s, then ask the registry again, and pick up a schema registered meanwhile', async () => {
    let now = 1_000_000;
    const getLatestSchemaId = jest.fn().mockRejectedValueOnce(responseError(404)).mockResolvedValue(9);
    const serializer = new AvroEventSerializer(fakeRegistry({ getLatestSchemaId }), () => now);

    await expect(serializer.serialize('offer.changed', envelope)).rejects.toBeInstanceOf(EventSchemaMissingError);
    await expect(serializer.serialize('offer.changed', envelope)).rejects.toBeInstanceOf(EventSchemaMissingError);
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
