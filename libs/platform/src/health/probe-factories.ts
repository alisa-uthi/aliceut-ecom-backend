// The consumer, relay and scheduler probes. The api probes (MongoDB, Redis) live in api-probe-factories.ts and are loaded lazily.
import { elasticsearchPing, schemaRegistryPing } from './adapters/http-ping';
import { KafkaPing } from './adapters/kafka.ping';
import { PostgresPing } from './adapters/postgres.ping';
import type { DependencyProbe, HealthOptions, PingPort } from './health.types';
import { PingProbe } from './ping.probe';
import { ConsumersProbe, OutboxRelayProbe, type WorkerStateRegistry } from './worker-state.registry';

export interface ConsumerHealthConfig extends HealthOptions {
  /** Kafka client id of the health probe; the module passes `${SERVICE_NAME}-health`. */
  clientId?: string | undefined;
  databaseUrl: string;
  elasticsearchNode: string;
  kafkaBrokers: string;
  schemaRegistryUrl: string;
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

/**
 * A Kafka consumer process (the search consumers): Postgres (dedupe store), Kafka, Schema Registry and Elasticsearch (the
 * index it writes) are fatal, then the consumer groups' own state. No Mongo, MinIO or SMTP: the process never touches them.
 */
export function buildConsumerProbes(config: ConsumerHealthConfig, registry: WorkerStateRegistry): DependencyProbe[] {
  const timeout = config.probeTimeoutMs;
  return [
    probe('postgres', true, new PostgresPing(config.databaseUrl, timeout)),
    probe('kafka', true, new KafkaPing(config.kafkaBrokers, timeout, config.clientId ?? 'aliceut-consumer-health')),
    probe('schemaRegistry', true, schemaRegistryPing(config.schemaRegistryUrl)),
    probe('elasticsearch', true, elasticsearchPing(config.elasticsearchNode)),
    new ConsumersProbe(registry),
  ];
}
