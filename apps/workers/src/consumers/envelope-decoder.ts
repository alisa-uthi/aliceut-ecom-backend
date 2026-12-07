import { SchemaRegistry } from '@kafkajs/confluent-schema-registry';

import { validateEnvelope, type EventEnvelope } from '@lib/contracts';

export interface EnvelopeDecoder {
  decode(value: Buffer): Promise<EventEnvelope>;
}

/** Avro bytes to an event envelope through the Schema Registry (the writer schema id is in the bytes). */
export class AvroEnvelopeDecoder implements EnvelopeDecoder {
  constructor(private readonly registry: Pick<SchemaRegistry, 'decode'>) {}

  static fromUrl(schemaRegistryUrl: string): AvroEnvelopeDecoder {
    return new AvroEnvelopeDecoder(new SchemaRegistry({ host: schemaRegistryUrl }));
  }

  async decode(value: Buffer): Promise<EventEnvelope> {
    const decoded: unknown = await this.registry.decode(value);
    const problems = validateEnvelope(decoded);
    if (problems.length > 0) {
      throw new Error(`Decoded message is not an event envelope: ${problems.join('; ')}`);
    }
    return decoded as EventEnvelope;
  }
}
