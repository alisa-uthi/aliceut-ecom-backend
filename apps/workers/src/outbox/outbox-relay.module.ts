import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PlatformModule } from '@lib/platform';

import { AvroEventSerializer } from './avro-event-serializer';
import { KafkajsEventPublisher } from './kafkajs-event-publisher';
import { OutboxRelay } from './outbox-relay';
import { OutboxRelayStatus } from './outbox-relay-status';
import {
  EVENT_PUBLISHER,
  EVENT_SERIALIZER,
  OUTBOX_RELAY_SETTINGS,
  type OutboxRelaySettings,
} from './outbox-relay.ports';

/**
 * Wires the relay with its real adapters. Needs a TypeORM DataSource from the composition root
 * (WorkersModule). Config is read through ConfigService, never process.env.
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
        KafkajsEventPublisher.fromBrokerList(
          config.getOrThrow<string>('KAFKA_BROKERS'),
          config.getOrThrow<string>('SERVICE_NAME'),
        ),
    },
    OutboxRelayStatus,
    OutboxRelay,
  ],
  exports: [OutboxRelay, OutboxRelayStatus],
})
export class OutboxRelayModule {}
