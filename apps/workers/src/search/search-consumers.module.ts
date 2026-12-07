import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Kafka, logLevel } from 'kafkajs';

import { PlatformModule, PROCESSED_EVENT_STORE, WorkerStateRegistry, type IProcessedEventStore } from '@lib/platform';
import { HttpProductIndexWriter, SEARCH_CONSUMER_GROUPS, type ProductIndexWriter } from '@lib/search';

import { SearchConsumersService } from './search-consumers.service';
import { PRODUCT_INDEX_WRITER, SEARCH_CONSUMERS } from './search-consumers.tokens';
import { DEAD_LETTER_PUBLISHER, ENVELOPE_DECODER } from '../consumers/consumers.tokens';
import { KafkaDeadLetterSink } from '../consumers/dead-letter';
import { AvroEnvelopeDecoder, type EnvelopeDecoder } from '../consumers/envelope-decoder';
import { KafkaGroupConsumer, type StartableConsumer } from '../consumers/kafka-group-consumer';
import { MessageProcessor } from '../consumers/message-processor';
import type { EventPublisher } from '../kafka/event-publisher.port';
import { KafkajsEventPublisher } from '../kafka/kafkajs-event-publisher';

const RESTART_DELAY_MS = 5000;

/**
 * Hosts every group in `SEARCH_CONSUMER_GROUPS` (US-P-11); to add one, see the checklist on that list in
 * `libs/search`. This module is the generic part: it builds a MessageProcessor (decode, dedupe, retry, DLQ) and a
 * KafkaGroupConsumer per group and needs no change when a group is added. Import it AFTER SearchIndexModule in the
 * composition root: that module's `onModuleInit` creates the index, this one starts consuming in
 * `onApplicationBootstrap`.
 */
@Module({
  imports: [PlatformModule],
  providers: [
    {
      provide: PRODUCT_INDEX_WRITER,
      inject: [ConfigService],
      useFactory: (config: ConfigService): ProductIndexWriter => new HttpProductIndexWriter(config.getOrThrow<string>('ELASTICSEARCH_NODE')),
    },
    {
      provide: ENVELOPE_DECODER,
      inject: [ConfigService],
      useFactory: (config: ConfigService): EnvelopeDecoder => AvroEnvelopeDecoder.fromUrl(config.getOrThrow<string>('SCHEMA_REGISTRY_URL')),
    },
    {
      provide: DEAD_LETTER_PUBLISHER,
      inject: [ConfigService],
      useFactory: (config: ConfigService): EventPublisher =>
        KafkajsEventPublisher.fromBrokerList(config.getOrThrow<string>('KAFKA_BROKERS'), `${config.getOrThrow<string>('SERVICE_NAME')}-search-dlq`, {
          retries: config.getOrThrow<number>('KAFKA_PRODUCER_RETRIES'),
          requestTimeoutMs: config.getOrThrow<number>('KAFKA_REQUEST_TIMEOUT_MS'),
          connectionTimeoutMs: config.getOrThrow<number>('KAFKA_CONNECTION_TIMEOUT_MS'),
        }),
    },
    {
      provide: SEARCH_CONSUMERS,
      inject: [ConfigService, PROCESSED_EVENT_STORE, PRODUCT_INDEX_WRITER, ENVELOPE_DECODER, DEAD_LETTER_PUBLISHER],
      useFactory: (
        config: ConfigService,
        store: IProcessedEventStore,
        writer: ProductIndexWriter,
        decoder: EnvelopeDecoder,
        dlqPublisher: EventPublisher,
      ): StartableConsumer[] => {
        const kafka = new Kafka({
          brokers: config
            .getOrThrow<string>('KAFKA_BROKERS')
            .split(',')
            .map((broker) => broker.trim()),
          clientId: `${config.getOrThrow<string>('SERVICE_NAME')}-search`,
          logLevel: logLevel.NOTHING,
          requestTimeout: config.getOrThrow<number>('KAFKA_REQUEST_TIMEOUT_MS'),
          connectionTimeout: config.getOrThrow<number>('KAFKA_CONNECTION_TIMEOUT_MS'),
        });
        const sink = new KafkaDeadLetterSink(dlqPublisher);
        const settings = {
          retryBaseMs: config.getOrThrow<number>('SEARCH_CONSUMER_RETRY_BASE_MS'),
          retryMaxMs: config.getOrThrow<number>('SEARCH_CONSUMER_RETRY_MAX_MS'),
          retryWindowMs: config.getOrThrow<number>('SEARCH_CONSUMER_RETRY_WINDOW_MS'),
        };
        return SEARCH_CONSUMER_GROUPS.map((definition) => {
          const processor = new MessageProcessor({
            group: definition.group,
            decoder,
            store,
            handle: (event) => definition.handle(event, writer),
            deadLetter: sink,
            settings,
          });
          return new KafkaGroupConsumer(kafka, definition, processor, config.getOrThrow<number>('SEARCH_CONSUMER_SESSION_TIMEOUT_MS'));
        });
      },
    },
    {
      provide: SearchConsumersService,
      inject: [SEARCH_CONSUMERS, WorkerStateRegistry, DEAD_LETTER_PUBLISHER],
      useFactory: (consumers: StartableConsumer[], registry: WorkerStateRegistry, dlqPublisher: EventPublisher): SearchConsumersService =>
        new SearchConsumersService(consumers, registry, { restartDelayMs: RESTART_DELAY_MS, onStop: () => dlqPublisher.close() }),
    },
  ],
})
export class SearchConsumersModule {}
