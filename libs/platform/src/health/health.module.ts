import { Module, type DynamicModule, type Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { HealthController } from './health.controller';
import { HealthService } from './health.service';
import { HEALTH_OPTIONS, HEALTH_PROBES, type DependencyProbe, type HealthOptions } from './health.types';
import { buildApiProbes, buildRelayProbes, buildSchedulerProbes, buildWorkersProbes } from './probe-factories';
import { WorkerStateRegistry } from './worker-state.registry';

const DEFAULT_PROBE_TIMEOUT_MS = 2000;
const DEFAULT_TOTAL_TIMEOUT_MS = 5000;
const DEFAULT_CACHE_MS = 2000;
const DEFAULT_REDIS_PORT = 6379;

function healthOptions(config: ConfigService): HealthOptions {
  return {
    probeTimeoutMs: config.get<number>('HEALTH_PROBE_TIMEOUT_MS') ?? DEFAULT_PROBE_TIMEOUT_MS,
    totalTimeoutMs: config.get<number>('HEALTH_TOTAL_TIMEOUT_MS') ?? DEFAULT_TOTAL_TIMEOUT_MS,
    cacheMs: config.get<number>('HEALTH_CACHE_MS') ?? DEFAULT_CACHE_MS,
  };
}

const optionsProvider: Provider = { provide: HEALTH_OPTIONS, useFactory: healthOptions, inject: [ConfigService] };

/**
 * Wires the health probe (api-design/health.md). `forApi` serves the api `HealthController`;
 * `forWorkers` and `forRelay` only provide the service and the state registry: the workers app owns its own
 * controller (a deliberately distinct class). `withProbes` is the test seam: it replaces the real
 * adapters with fakes and touches no infrastructure.
 */
@Module({})
export class HealthModule {
  static forApi(): DynamicModule {
    return {
      module: HealthModule,
      controllers: [HealthController],
      providers: [
        optionsProvider,
        {
          provide: HEALTH_PROBES,
          useFactory: (config: ConfigService, options: HealthOptions): DependencyProbe[] =>
            buildApiProbes({
              ...options,
              databaseUrl: config.getOrThrow<string>('DATABASE_URL'),
              redisUrl: config.get<string>('REDIS_URL'),
              redisHost: config.get<string>('REDIS_HOST'),
              redisPort: config.get<number>('REDIS_PORT') ?? DEFAULT_REDIS_PORT,
              mongodbUri: config.getOrThrow<string>('MONGODB_URI'),
              elasticsearchNode: config.getOrThrow<string>('ELASTICSEARCH_NODE'),
              kafkaBrokers: config.getOrThrow<string>('KAFKA_BROKERS'),
              schemaRegistryUrl: config.getOrThrow<string>('SCHEMA_REGISTRY_URL'),
              minioEndpoint: config.getOrThrow<string>('MINIO_ENDPOINT'),
            }),
          inject: [ConfigService, HEALTH_OPTIONS],
        },
        HealthService,
      ],
      exports: [HealthService],
    };
  }

  /**
   * Global, and imported exactly once by the workers composition root: every `forWorkers()` call
   * builds a distinct dynamic module with its OWN WorkerStateRegistry, so the consumers
   * and the metrics must all reach the one the health probe reads through the global scope, never
   * by importing this module a second time.
   */
  static forWorkers(): DynamicModule {
    return {
      module: HealthModule,
      global: true,
      providers: [
        optionsProvider,
        WorkerStateRegistry,
        {
          provide: HEALTH_PROBES,
          useFactory: (config: ConfigService, options: HealthOptions, registry: WorkerStateRegistry): DependencyProbe[] =>
            buildWorkersProbes(
              {
                ...options,
                databaseUrl: config.getOrThrow<string>('DATABASE_URL'),
                mongodbUri: config.getOrThrow<string>('MONGODB_URI'),
                elasticsearchNode: config.getOrThrow<string>('ELASTICSEARCH_NODE'),
                kafkaBrokers: config.getOrThrow<string>('KAFKA_BROKERS'),
                schemaRegistryUrl: config.getOrThrow<string>('SCHEMA_REGISTRY_URL'),
                minioEndpoint: config.getOrThrow<string>('MINIO_ENDPOINT'),
                smtpHost: config.getOrThrow<string>('SMTP_HOST'),
                smtpPort: config.getOrThrow<number>('SMTP_PORT'),
              },
              registry,
            ),
          inject: [ConfigService, HEALTH_OPTIONS, WorkerStateRegistry],
        },
        HealthService,
      ],
      exports: [HealthService, WorkerStateRegistry],
    };
  }

  /**
   * For the single-purpose outbox-relay process (no Mongo, Elasticsearch, MinIO or SMTP): Postgres, Kafka and the
   * Schema Registry plus the relay's own state, and the global WorkerStateRegistry that `OutboxRelay` registers with.
   * The entry owns its own controller.
   */
  static forRelay(): DynamicModule {
    return {
      module: HealthModule,
      global: true,
      providers: [
        optionsProvider,
        WorkerStateRegistry,
        {
          provide: HEALTH_PROBES,
          useFactory: (config: ConfigService, options: HealthOptions, registry: WorkerStateRegistry): DependencyProbe[] =>
            buildRelayProbes(
              {
                ...options,
                databaseUrl: config.getOrThrow<string>('DATABASE_URL'),
                kafkaBrokers: config.getOrThrow<string>('KAFKA_BROKERS'),
                schemaRegistryUrl: config.getOrThrow<string>('SCHEMA_REGISTRY_URL'),
              },
              registry,
            ),
          inject: [ConfigService, HEALTH_OPTIONS, WorkerStateRegistry],
        },
        HealthService,
      ],
      exports: [HealthService, WorkerStateRegistry],
    };
  }

  /**
   * For a single-purpose scheduler process (no Kafka, Mongo, Elasticsearch or SMTP): a Postgres probe only, plus the
   * global WorkerStateRegistry that `JobRegistry` registers with. The entry owns its own controller.
   */
  static forScheduler(): DynamicModule {
    return {
      module: HealthModule,
      global: true,
      providers: [
        optionsProvider,
        WorkerStateRegistry,
        {
          provide: HEALTH_PROBES,
          useFactory: (config: ConfigService, options: HealthOptions): DependencyProbe[] =>
            buildSchedulerProbes({ ...options, databaseUrl: config.getOrThrow<string>('DATABASE_URL') }),
          inject: [ConfigService, HEALTH_OPTIONS],
        },
        HealthService,
      ],
      exports: [HealthService, WorkerStateRegistry],
    };
  }

  static withProbes(probes: DependencyProbe[], options: HealthOptions, withController = true): DynamicModule {
    return {
      module: HealthModule,
      controllers: withController ? [HealthController] : [],
      providers: [
        { provide: HEALTH_OPTIONS, useValue: options },
        { provide: HEALTH_PROBES, useValue: probes },
        HealthService,
      ],
      exports: [HealthService],
    };
  }
}
