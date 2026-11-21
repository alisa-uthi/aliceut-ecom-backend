import { SchemaRegistry } from '@kafkajs/confluent-schema-registry';

import type { EventEnvelope } from '@lib/contracts';
import { EventSerializationError } from '@lib/platform';

import type { EventSerializer } from './outbox-relay.ports';

/** The subject a topic's schema is registered under (kafka-events.md 2: one `<topic>-value` per topic). */
export function subjectForTopic(topic: string): string {
  return `${topic}-value`;
}

/**
 * Avro serializer over the Confluent Schema Registry. The schemas themselves are registered by
 * CI and the `schema-init` one-shot (ADR-0012); this adapter only looks the latest one up by
 * subject and fails clearly when it is absent, so a missing schema surfaces as a failed attempt
 * on the row rather than as an opaque 404.
 */
export class AvroEventSerializer implements EventSerializer {
  private readonly schemaIds = new Map<string, number>();

  constructor(private readonly registry: SchemaRegistry) {}

  static fromUrl(schemaRegistryUrl: string): AvroEventSerializer {
    return new AvroEventSerializer(new SchemaRegistry({ host: schemaRegistryUrl }));
  }

  async serialize(topic: string, envelope: EventEnvelope): Promise<Buffer> {
    const subject = subjectForTopic(topic);
    const schemaId = await this.resolveSchemaId(subject);
    try {
      return await this.registry.encode(schemaId, envelope);
    } catch (error) {
      throw new EventSerializationError(`The event does not fit the registered schema for subject "${subject}".`, {
        subject,
        schemaId,
        eventId: envelope.event_id,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async resolveSchemaId(subject: string): Promise<number> {
    const cached = this.schemaIds.get(subject);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const id = await this.registry.getLatestSchemaId(subject);
      this.schemaIds.set(subject, id);
      return id;
    } catch (error) {
      throw new EventSerializationError(
        `No Avro schema is registered for subject "${subject}"; register libs/contracts/avro/<topic>.avsc (ADR-0012).`,
        { subject, cause: error instanceof Error ? error.message : String(error) },
      );
    }
  }
}
