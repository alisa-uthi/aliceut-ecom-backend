import { Module, type DynamicModule, type InjectionToken, type Type } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Kafka, logLevel } from 'kafkajs';

import type { EventEnvelope } from '@lib/contracts';

import { DEAD_LETTER_PUBLISHER, ENVELOPE_DECODER, GROUP_CONSUMERS } from './consumers.tokens';
import { KafkaDeadLetterSink } from './dead-letter';
import { AvroEnvelopeDecoder, type EnvelopeDecoder } from './envelope-decoder';
import { GroupConsumersService } from './group-consumers.service';
import { KafkaGroupConsumer, type StartableConsumer } from './kafka-group-consumer';
import { MessageProcessor } from './message-processor';
import { WorkerStateRegistry } from '../health/worker-state.registry';
import { PROCESSED_EVENT_STORE, type IProcessedEventStore } from '../idempotency/processed-event.types';
import { PlatformModule } from '../platform.module';
import type { EventPublisher } from '../relay/event-publisher.port';
import { KafkajsEventPublisher } from '../relay/kafkajs-event-publisher';

const RESTART_DELAY_MS = 5000;

/** What a group does with one decoded event: the side effect only; decode, dedupe, retry and the DLQ are the module's. */
export type ConsumerHandler = (event: EventEnvelope) => Promise<void>;

export interface KafkaConsumerModuleOptions {
  /** Kafka consumer group id; also names the `<group>.dlq` topic. */
  group: string;
  topic: string;
  /**
   * Prefix of the four tuning variables the module reads through ConfigService: `<prefix>_RETRY_BASE_MS`, `_RETRY_MAX_MS`,
   * `_RETRY_WINDOW_MS` and `_SESSION_TIMEOUT_MS`. The host's env schema defines them.
   */
  settingsPrefix: string;
  /** Modules that export what `handler` needs. */
  imports?: Array<Type<unknown> | DynamicModule>;
  /** Tokens passed to `handler`, in order. */
  inject?: InjectionToken[];
  /** Builds the event handler from the injected dependencies. */
  handler: (...deps: never[]) => ConsumerHandler;
}

/**
 * One Kafka consumer group in one process (kafka-events.md 4): a MessageProcessor (decode, dedupe on event_id, retry in
 * place, dead-letter) and a KafkaGroupConsumer, started in `onApplicationBootstrap` (after every module's `onModuleInit`,
 * so a host that prepares something in `onModuleInit`, such as an index, is ready first). Needs the host to provide a
 * global TypeORM DataSource, `HealthModule.forConsumer()` (the global WorkerStateRegistry) and the Kafka and Schema
 * Registry variables of `kafkaProducerEnvSchema()` (the dead-letter publisher). Kept off the `@lib/platform` barrel:
 * import it from `@lib/platform/consumer`.
 */
@Module({})
export class KafkaConsumerModule {
  static register(options: KafkaConsumerModuleOptions): DynamicModule {
    const setting = (config: ConfigService, name: string): number => config.getOrThrow<number>(`${options.settingsPrefix}_${name}`);
    const CONSUMER_HANDLER = Symbol(`ConsumerHandler:${options.group}`);
    return {
      module: KafkaConsumerModule,
      imports: [PlatformModule, ...(options.imports ?? [])],
      providers: [
        { provide: CONSUMER_HANDLER, inject: options.inject ?? [], useFactory: options.handler },
        {
          provide: ENVELOPE_DECODER,
          inject: [ConfigService],
          useFactory: (config: ConfigService): EnvelopeDecoder => AvroEnvelopeDecoder.fromUrl(config.getOrThrow<string>('SCHEMA_REGISTRY_URL')),
        },
        {
          provide: DEAD_LETTER_PUBLISHER,
          inject: [ConfigService],
          useFactory: (config: ConfigService): EventPublisher =>
            KafkajsEventPublisher.fromBrokerList(config.getOrThrow<string>('KAFKA_BROKERS'), `${config.getOrThrow<string>('SERVICE_NAME')}-dlq`, {
              retries: config.getOrThrow<number>('KAFKA_PRODUCER_RETRIES'),
              requestTimeoutMs: config.getOrThrow<number>('KAFKA_REQUEST_TIMEOUT_MS'),
              connectionTimeoutMs: config.getOrThrow<number>('KAFKA_CONNECTION_TIMEOUT_MS'),
            }),
        },
        {
          provide: GROUP_CONSUMERS,
          inject: [ConfigService, PROCESSED_EVENT_STORE, ENVELOPE_DECODER, DEAD_LETTER_PUBLISHER, CONSUMER_HANDLER],
          useFactory: (
            config: ConfigService,
            store: IProcessedEventStore,
            decoder: EnvelopeDecoder,
            dlqPublisher: EventPublisher,
            handle: ConsumerHandler,
          ): StartableConsumer[] => {
            const kafka = new Kafka({
              brokers: config
                .getOrThrow<string>('KAFKA_BROKERS')
                .split(',')
                .map((broker) => broker.trim()),
              clientId: config.getOrThrow<string>('SERVICE_NAME'),
              logLevel: logLevel.NOTHING,
              requestTimeout: config.getOrThrow<number>('KAFKA_REQUEST_TIMEOUT_MS'),
              connectionTimeout: config.getOrThrow<number>('KAFKA_CONNECTION_TIMEOUT_MS'),
            });
            const processor = new MessageProcessor({
              group: options.group,
              decoder,
              store,
              handle,
              deadLetter: new KafkaDeadLetterSink(dlqPublisher),
              settings: {
                retryBaseMs: setting(config, 'RETRY_BASE_MS'),
                retryMaxMs: setting(config, 'RETRY_MAX_MS'),
                retryWindowMs: setting(config, 'RETRY_WINDOW_MS'),
              },
            });
            return [new KafkaGroupConsumer(kafka, { group: options.group, topic: options.topic }, processor, setting(config, 'SESSION_TIMEOUT_MS'))];
          },
        },
        {
          provide: GroupConsumersService,
          inject: [GROUP_CONSUMERS, WorkerStateRegistry, DEAD_LETTER_PUBLISHER],
          useFactory: (consumers: StartableConsumer[], registry: WorkerStateRegistry, dlqPublisher: EventPublisher): GroupConsumersService =>
            new GroupConsumersService(consumers, registry, { restartDelayMs: RESTART_DELAY_MS, onStop: () => dlqPublisher.close() }),
        },
      ],
    };
  }
}
