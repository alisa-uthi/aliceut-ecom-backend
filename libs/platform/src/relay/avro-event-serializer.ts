import { SchemaRegistry } from '@kafkajs/confluent-schema-registry';

import type { EventEnvelope } from '@lib/contracts';

import { isInfrastructureError, isSchemaMissingError } from './infrastructure-error';
import type { EventSerializer } from './outbox-relay.ports';
import { EventInfrastructureError, EventSchemaMissingError, EventSerializationError } from '../errors/platform-errors';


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
  error: EventInfrastructureError | EventSchemaMissingError;
  expiresAt: number;
}

/**
 * Avro serializer over the Confluent Schema Registry. The schemas are registered by CI and the
 * `schema-init` one-shot (ADR-0012); this adapter looks the latest one up by subject.
 *
 * Failure classes (the relay treats them differently):
 * - the registry unreachable, timing out or answering 5xx -> infrastructure (EventInfrastructureError):
 *   the row keeps its attempts and the relay backs off;
 * - the registry answers 404 for the subject -> EventSchemaMissingError: a condition of that TOPIC.
 *   The relay skips the topic and keeps publishing the others (it is permanent, so it must not stop
 *   the pass the way an outage does);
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
      const wrapped = this.classifyResolveFailure(topicOf(subject), subject, error);
      this.failures.set(subject, { error: wrapped, expiresAt: now + SCHEMA_NEGATIVE_TTL_MS });
      throw wrapped;
    }
  }

  /**
   * A 404 is a MISSING SCHEMA, a condition of that topic until someone registers it. Anything else
   * the registry did (unreachable, timeout, 5xx) is an outage, which stops the pass. They must not be
   * conflated: wrapping a permanent 404 as an outage made one unregistered topic block every topic.
   * Anything unrecognised is treated as an outage too, the safe side: it keeps the row's attempts.
   */
  private classifyResolveFailure(topic: string, subject: string, error: unknown): EventInfrastructureError | EventSchemaMissingError {
    const context = { subject, cause: errorText(error) };
    if (isSchemaMissingError(error) && !isInfrastructureError(error)) {
      return new EventSchemaMissingError(
        topic,
        `No Avro schema is registered for subject "${subject}"; register libs/contracts/avro/${topic}.avsc (ADR-0012).`,
        context,
      );
    }
    return new EventInfrastructureError(`The Schema Registry is unavailable for subject "${subject}".`, context);
  }
}

/** Inverse of subjectForTopic. */
function topicOf(subject: string): string {
  return subject.endsWith('-value') ? subject.slice(0, -'-value'.length) : subject;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
