// Outbox relay entry point (`@lib/platform/relay`). Kept off the main barrel so apps that do not relay
// (api) never load avsc, the schema registry client or the Kafka producer.
// Host contract: see the OutboxRelayModule doc comment.
export { OutboxRelayModule } from './src/relay/outbox-relay.module';
export { OutboxRelay } from './src/relay/outbox-relay';
export { EVENT_SERIALIZER, OUTBOX_RELAY_SETTINGS } from './src/relay/outbox-relay.ports';
export type { EventSerializer, OutboxRelaySettings } from './src/relay/outbox-relay.ports';
export { outboxRelayEnvSchema, kafkaProducerEnvSchema } from './src/relay/outbox-relay.env';
export { AvroEventSerializer, subjectForTopic } from './src/relay/avro-event-serializer';
export { EVENT_PUBLISHER } from './src/relay/event-publisher.port';
export type { EventPublisher, OutboundMessage } from './src/relay/event-publisher.port';
export { KafkajsEventPublisher, DEFAULT_KAFKA_PUBLISHER_OPTIONS } from './src/relay/kafkajs-event-publisher';
export type { KafkaPublisherOptions } from './src/relay/kafkajs-event-publisher';
export { isInfrastructureError, isSchemaMissingError } from './src/relay/infrastructure-error';
export { backoffDelayMs, shouldDeferForBackoff } from './src/relay/retry-backoff';
