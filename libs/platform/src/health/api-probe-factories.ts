import { elasticsearchPing, minioPing, schemaRegistryPing } from './adapters/http-ping';
import { KafkaPing } from './adapters/kafka.ping';
import { MongoPing } from './adapters/mongo.ping';
import { PostgresPing } from './adapters/postgres.ping';
import { RedisPing } from './adapters/redis.ping';
import type { DependencyProbe, HealthOptions } from './health.types';
import { PingProbe } from './ping.probe';

/** Plain values the factory needs, read from validated config by the module. */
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

/**
 * The seven api dependencies and their fatal flags, exactly as health.md "DB Mapping > api". Kept in its own file, loaded
 * lazily by `HealthModule.forApi()`, so a consumer, relay or scheduler process never loads (or bundles) the MongoDB and
 * Redis clients.
 */
export function buildApiProbes(config: ApiHealthConfig): DependencyProbe[] {
  const timeout = config.probeTimeoutMs;
  return [
    new PingProbe('postgres', true, new PostgresPing(config.databaseUrl, timeout)),
    new PingProbe('redis', true, new RedisPing({ url: config.redisUrl, host: config.redisHost, port: config.redisPort, commandTimeoutMs: timeout })),
    new PingProbe('mongodb', false, new MongoPing(config.mongodbUri, timeout)),
    new PingProbe('elasticsearch', false, elasticsearchPing(config.elasticsearchNode)),
    new PingProbe('kafka', false, new KafkaPing(config.kafkaBrokers, timeout, 'aliceut-api-health')),
    new PingProbe('schemaRegistry', false, schemaRegistryPing(config.schemaRegistryUrl)),
    new PingProbe('minio', false, minioPing(config.minioEndpoint)),
  ];
}
