import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PlatformModule } from '@lib/platform';

import { AvroEventSerializer } from './avro-event-serializer';
import { OutboxRelay } from './outbox-relay';
import { EVENT_SERIALIZER, OUTBOX_RELAY_SETTINGS, type OutboxRelaySettings } from './outbox-relay.ports';
import { EVENT_PUBLISHER } from '../kafka/event-publisher.port';
import { KafkajsEventPublisher } from '../kafka/kafkajs-event-publisher';

/**
 * Wires the relay with its real adapters. Needs a TypeORM DataSource from the composition root
 * (WorkersModule) and the global WorkerStateRegistry of HealthModule.forWorkers(), which the relay
 * registers itself with on start. Config is read through ConfigService, never process.env.
 */
@Module({
  imports: [PlatformModule],
  providers: [
    {
      provide: OUTBOX_RELAY_SETTINGS,
      inject: [ConfigService],
      useFactory: (config: ConfigService): OutboxRelaySettings => ({
        pollIntervalMs: config.getOrThrow<number>('OUTBOX_POLL_INTERVAL_MS'),
        batchSize: config.getOrThrow<number>('OUTBOX_BATCH_SIZE'),
        maxAttempts: config.getOrThrow<number>('OUTBOX_MAX_ATTEMPTS'),
        retryBaseMs: config.getOrThrow<number>('OUTBOX_RETRY_BASE_MS'),
        retryMaxMs: config.getOrThrow<number>('OUTBOX_RETRY_MAX_MS'),
        passDeadlineMs: config.getOrThrow<number>('OUTBOX_PASS_DEADLINE_MS'),
        missingSchemaMaxPasses: config.getOrThrow<number>('OUTBOX_MISSING_SCHEMA_MAX_PASSES'),
        stopTimeoutMs: config.getOrThrow<number>('OUTBOX_STOP_TIMEOUT_MS'),
        backlogCacheMs: config.getOrThrow<number>('HEALTH_CACHE_MS'),
      }),
    },
    {
      provide: EVENT_SERIALIZER,
      inject: [ConfigService],
      useFactory: (config: ConfigService): AvroEventSerializer =>
        AvroEventSerializer.fromUrl(config.getOrThrow<string>('SCHEMA_REGISTRY_URL')),
    },
    {
      provide: EVENT_PUBLISHER,
      inject: [ConfigService],
      useFactory: (config: ConfigService): KafkajsEventPublisher =>
        KafkajsEventPublisher.fromBrokerList(config.getOrThrow<string>('KAFKA_BROKERS'), config.getOrThrow<string>('SERVICE_NAME'), {
          retries: config.getOrThrow<number>('KAFKA_PRODUCER_RETRIES'),
          requestTimeoutMs: config.getOrThrow<number>('KAFKA_REQUEST_TIMEOUT_MS'),
          connectionTimeoutMs: config.getOrThrow<number>('KAFKA_CONNECTION_TIMEOUT_MS'),
        }),
    },
    OutboxRelay,
  ],
  exports: [OutboxRelay],
})
export class OutboxRelayModule {}
