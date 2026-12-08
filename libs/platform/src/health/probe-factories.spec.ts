import { buildApiProbes, buildRelayProbes, buildSchedulerProbes, buildWorkersProbes } from './probe-factories';
import { WorkerStateRegistry } from './worker-state.registry';

const base = {
  probeTimeoutMs: 100,
  totalTimeoutMs: 200,
  databaseUrl: 'postgres://u:p@127.0.0.1:1/db',
  mongodbUri: 'mongodb://127.0.0.1:1/db',
  elasticsearchNode: 'http://127.0.0.1:1',
  kafkaBrokers: '127.0.0.1:1',
  schemaRegistryUrl: 'http://127.0.0.1:1',
  minioEndpoint: '127.0.0.1',
};

const summary = (probes: { name: string; fatal: boolean }[]): Record<string, boolean> =>
  Object.fromEntries(probes.map((p) => [p.name, p.fatal]));

describe('probe factories', () => {
  it('should build the seven api dependencies with the fatal flags of health.md', () => {
    const probes = buildApiProbes({ ...base, redisUrl: 'redis://127.0.0.1:1' });

    expect(summary(probes)).toEqual({
      postgres: true,
      redis: true,
      mongodb: false,
      elasticsearch: false,
      kafka: false,
      schemaRegistry: false,
      minio: false,
    });
  });

  it('should build the workers checks with Kafka and Schema Registry fatal, and no relay check', () => {
    const probes = buildWorkersProbes({ ...base, smtpHost: 'mailpit', smtpPort: 1025 }, new WorkerStateRegistry());

    expect(summary(probes)).toEqual({
      postgres: true,
      kafka: true,
      schemaRegistry: true,
      mongodb: false,
      elasticsearch: false,
      minio: false,
      smtp: false,
      consumers: true,
    });
  });

  it('should build the relay checks: postgres, kafka and schema registry fatal, the relay itself non-fatal', () => {
    const probes = buildRelayProbes({ ...base }, new WorkerStateRegistry());

    expect(summary(probes)).toEqual({ postgres: true, kafka: true, schemaRegistry: true, outboxRelay: false });
  });

  it('should build only a fatal postgres check for a scheduler-only process', () => {
    expect(summary(buildSchedulerProbes({ ...base }))).toEqual({ postgres: true });
  });

  it('should create no client until a probe runs: closing an unused probe is a no-op', async () => {
    const probes = buildApiProbes({ ...base, redisUrl: 'redis://127.0.0.1:1' });

    await expect(Promise.all(probes.map(async (probe) => probe.close?.()))).resolves.toHaveLength(7);
  });
});
