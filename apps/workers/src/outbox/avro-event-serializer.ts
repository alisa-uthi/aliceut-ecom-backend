import { SchemaRegistry } from '@kafkajs/confluent-schema-registry';

import type { EventEnvelope } from '@lib/contracts';
import { EventInfrastructureError, EventSerializationError } from '@lib/platform';

import { isInfrastructureError } from './infrastructure-error';
import type { EventSerializer } from './outbox-relay.ports';

/** The subject a topic's schema is registered under (kafka-events.md 2: one `<topic>-value` per topic). */
export function subjectForTopic(topic: string): string {
  return `${topic}-value`;
}

/** A resolved id is trusted for 10 minutes: a schema is immutable per id, only "latest" can move on. */
export const SCHEMA_ID_TTL_MS = 10 * 60_000;
/** A failed lookup is remembered for 30 s, so a missing subject is not re-fetched for every row. */
export const SCHEMA_NEGATIVE_TTL_MS = 30_000;

interface CachedId {
  id: number;
  expiresAt: number;
}
interface CachedFailure {
  error: EventInfrastructureError;
  expiresAt: number;
}

/**
 * Avro serializer over the Confluent Schema Registry. The schemas are registered by CI and the
 * `schema-init` one-shot (ADR-0012); this adapter looks the latest one up by subject.
 *
 * Failure classes (the relay treats them differently):
 * - the registry unreachable, answering 5xx, or the subject not registered yet -> infrastructure
 *   (EventInfrastructureError): the row keeps its attempts and the relay backs off;
 * - the event does not fit the registered schema -> EventSerializationError: a row error.
 */
export class AvroEventSerializer implements EventSerializer {
  private readonly schemaIds = new Map<string, CachedId>();
  private readonly failures = new Map<string, CachedFailure>();

  constructor(
    private readonly registry: SchemaRegistry,
    private readonly now: () => number = Date.now,
  ) {}

  static fromUrl(schemaRegistryUrl: string): AvroEventSerializer {
    return new AvroEventSerializer(new SchemaRegistry({ host: schemaRegistryUrl }));
  }

  async serialize(topic: string, envelope: EventEnvelope): Promise<Buffer> {
    const subject = subjectForTopic(topic);
    const schemaId = await this.resolveSchemaId(subject);
    try {
      return await this.registry.encode(schemaId, envelope);
    } catch (error) {
      const context = { subject, schemaId, eventId: envelope.event_id, cause: errorText(error) };
      if (isInfrastructureError(error)) {
        throw new EventInfrastructureError(`The Schema Registry is unavailable for subject "${subject}".`, context);
      }
      throw new EventSerializationError(`The event does not fit the registered schema for subject "${subject}".`, context);
    }
  }

  private async resolveSchemaId(subject: string): Promise<number> {
    const now = this.now();
    const cached = this.schemaIds.get(subject);
    if (cached !== undefined && cached.expiresAt > now) {
      return cached.id;
    }
    const failure = this.failures.get(subject);
    if (failure !== undefined && failure.expiresAt > now) {
      throw failure.error;
    }
    try {
      const id = await this.registry.getLatestSchemaId(subject);
      this.schemaIds.set(subject, { id, expiresAt: now + SCHEMA_ID_TTL_MS });
      this.failures.delete(subject);
      return id;
    } catch (error) {
      // Any failure to resolve a subject is the registry's or the deployment's problem (down, 5xx,
      // 404 because schema-init has not run), never one row's: infrastructure for the whole topic.
      const wrapped = new EventInfrastructureError(
        `No Avro schema could be resolved for subject "${subject}"; is the Schema Registry up and libs/contracts/avro/<topic>.avsc registered (ADR-0012)?`,
        { subject, cause: errorText(error) },
      );
      this.failures.set(subject, { error: wrapped, expiresAt: now + SCHEMA_NEGATIVE_TTL_MS });
      throw wrapped;
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
