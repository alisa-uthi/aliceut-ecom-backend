import { elasticsearchPing, minioPing, schemaRegistryPing } from './adapters/http-ping';
import { KafkaPing } from './adapters/kafka.ping';
import { MongoPing } from './adapters/mongo.ping';
import { PostgresPing } from './adapters/postgres.ping';
import { RedisPing } from './adapters/redis.ping';
import { TcpPing } from './adapters/tcp.ping';
import type { DependencyProbe, HealthOptions, PingPort } from './health.types';
import { PingProbe } from './ping.probe';
import { ConsumersProbe, OutboxRelayProbe, type WorkerStateRegistry } from './worker-state.registry';

/** Plain values the factories need, read from validated config by the module. */
export interface ApiHealthConfig extends HealthOptions {
  databaseUrl: string;
  redisUrl?: string | undefined;
  redisHost?: string | undefined;
  redisPort?: number | undefined;
  mongodbUri: string;
  elasticsearchNode: string;
  kafkaBrokers: string;
  schemaRegistryUrl: string;
  minioEndpoint: string;
}

export interface WorkersHealthConfig extends HealthOptions {
  databaseUrl: string;
  mongodbUri: string;
  elasticsearchNode: string;
  kafkaBrokers: string;
  schemaRegistryUrl: string;
  minioEndpoint: string;
  smtpHost: string;
  smtpPort: number;
}

export interface RelayHealthConfig extends HealthOptions {
  databaseUrl: string;
  kafkaBrokers: string;
  schemaRegistryUrl: string;
}

export interface SchedulerHealthConfig extends HealthOptions {
  databaseUrl: string;
}

const probe = (name: string, fatal: boolean, port: PingPort): DependencyProbe => new PingProbe(name, fatal, port);

/** The seven api dependencies and their fatal flags, exactly as health.md "DB Mapping > api". */
export function buildApiProbes(config: ApiHealthConfig): DependencyProbe[] {
  const timeout = config.probeTimeoutMs;
  return [
    probe('postgres', true, new PostgresPing(config.databaseUrl, timeout)),
    probe('redis', true, new RedisPing({ url: config.redisUrl, host: config.redisHost, port: config.redisPort, commandTimeoutMs: timeout })),
    probe('mongodb', false, new MongoPing(config.mongodbUri, timeout)),
    probe('elasticsearch', false, elasticsearchPing(config.elasticsearchNode)),
    probe('kafka', false, new KafkaPing(config.kafkaBrokers, timeout, 'aliceut-api-health')),
    probe('schemaRegistry', false, schemaRegistryPing(config.schemaRegistryUrl)),
    probe('minio', false, minioPing(config.minioEndpoint)),
  ];
}

/**
 * A scheduler-only process reports Postgres alone. No SchedulerProbe: an hourly job would read as down between
 * ticks and before its first one, and a restart cures neither.
 */
export function buildSchedulerProbes(config: SchedulerHealthConfig): DependencyProbe[] {
  return [probe('postgres', true, new PostgresPing(config.databaseUrl, config.probeTimeoutMs))];
}

/**
 * The outbox-relay process: Postgres, Kafka and the Schema Registry are fatal (the relay cannot publish without them),
 * then the relay's own lock and backlog, non-fatal like before the relay left workers.
 */
export function buildRelayProbes(config: RelayHealthConfig, registry: WorkerStateRegistry): DependencyProbe[] {
  const timeout = config.probeTimeoutMs;
  return [
    probe('postgres', true, new PostgresPing(config.databaseUrl, timeout)),
    probe('kafka', true, new KafkaPing(config.kafkaBrokers, timeout, 'aliceut-outbox-relay-health')),
    probe('schemaRegistry', true, schemaRegistryPing(config.schemaRegistryUrl)),
    new OutboxRelayProbe(registry),
  ];
}

/** The workers checks of health.md "DB Mapping > workers": dependencies, then the consumers' state. The relay has its own process. */
export function buildWorkersProbes(config: WorkersHealthConfig, registry: WorkerStateRegistry): DependencyProbe[] {
  const timeout = config.probeTimeoutMs;
  return [
    probe('postgres', true, new PostgresPing(config.databaseUrl, timeout)),
    probe('kafka', true, new KafkaPing(config.kafkaBrokers, timeout, 'aliceut-workers-health')),
    probe('schemaRegistry', true, schemaRegistryPing(config.schemaRegistryUrl)),
    probe('mongodb', false, new MongoPing(config.mongodbUri, timeout)),
    probe('elasticsearch', false, elasticsearchPing(config.elasticsearchNode)),
    probe('minio', false, minioPing(config.minioEndpoint)),
    probe('smtp', false, new TcpPing(config.smtpHost, config.smtpPort)),
    new ConsumersProbe(registry),
  ];
}
