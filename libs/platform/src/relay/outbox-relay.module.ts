import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PlatformModule } from '../platform.module';
import { AvroEventSerializer } from './avro-event-serializer';
import { EVENT_PUBLISHER } from './event-publisher.port';
import { KafkajsEventPublisher } from './kafkajs-event-publisher';
import { OutboxRelay } from './outbox-relay';
import { EVENT_SERIALIZER, OUTBOX_RELAY_SETTINGS, type OutboxRelaySettings } from './outbox-relay.ports';

/**
 * Wires the relay with its real adapters. Import it from `@lib/platform/relay`.
 *
 * Host contract (what the app mounting it must provide):
 *  - ConfigService, global (ConfigModule.forRoot({ isGlobal: true })).
 *  - A TypeORM DataSource (TypeOrmModule.forRoot is global).
 *  - The global WorkerStateRegistry from HealthModule.forWorkers(), which the relay registers with on start.
 *  - Env validated with the `outboxRelayEnvSchema()` fragment from the same entry point: SERVICE_NAME,
 *    HEALTH_CACHE_MS, KAFKA_BROKERS, SCHEMA_REGISTRY_URL, OUTBOX_* and KAFKA_PRODUCER_RETRIES,
 *    KAFKA_REQUEST_TIMEOUT_MS, KAFKA_CONNECTION_TIMEOUT_MS.
 *
 * Config is read through ConfigService, never process.env.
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
