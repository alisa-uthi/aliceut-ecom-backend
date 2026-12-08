import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';

import {
  ConsumersProbe,
  HEALTH_PROBES,
  OUTBOX_RELAY_STORE,
  OutboxRelayProbe,
  SchedulerProbe,
  WorkerStateRegistry,
  type DependencyProbe,
} from '@lib/platform';
import { ProductsIndexBootstrap } from '@lib/search';
import { configureApp, configureObservability } from '@lib/shared';

import { applyTestEnv, buildWorkersTestEnv } from '../../../tools/test-env';
import {
  WORKERS_ENV_FILE_PATHS,
  WORKERS_ENV_VALIDATION_OPTIONS,
  WORKERS_REQUIRED_VARS,
  workersEnvSchema,
} from '../src/config/env.validation';
import { FX_REFRESH_JOB, FxRateScheduler } from '../src/schedulers/fx-rate.scheduler';
import { JobRegistry } from '../src/schedulers/job-registry';
import { SEARCH_CONSUMERS } from '../src/search/search-consumers.tokens';

const up = (name: string, fatal: boolean): DependencyProbe => ({ name, fatal, check: () => Promise.resolve(undefined) });
const down = (name: string, fatal: boolean): DependencyProbe => ({
  name,
  fatal,
  check: () =>
    Promise.reject(Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:9092'), { code: 'ECONNREFUSED', syscall: 'connect' })),
});
const hang = (name: string, fatal: boolean): DependencyProbe => ({ name, fatal, check: () => new Promise<never>(() => undefined) });

/** The dependency half of the workers checks, with the fatal flags of health.md. */
function dependencies(replace: Record<string, DependencyProbe> = {}): DependencyProbe[] {
  const spec: Array<[string, boolean]> = [
    ['postgres', true],
    ['kafka', true],
    ['schemaRegistry', true],
    ['mongodb', false],
    ['elasticsearch', false],
    ['minio', false],
    ['smtp', false],
  ];
  return spec.map(([name, fatal]) => replace[name] ?? up(name, fatal));
}

describe('workers health (integration, fake probes)', () => {
  let restoreEnv: () => void;
  let app: INestApplication | undefined;
  let registry: WorkerStateRegistry;

  /** Boots the real WorkersModule with the dependency probes faked; state probes read the real registry. */
  async function boot(build: (registry: WorkerStateRegistry) => DependencyProbe[]): Promise<App> {
    restoreEnv = applyTestEnv(buildWorkersTestEnv({ HEALTH_PROBE_TIMEOUT_MS: '150', HEALTH_TOTAL_TIMEOUT_MS: '400', HEALTH_CACHE_MS: '0' }));
    // ConfigModule.forRoot validates when the module file is evaluated, so load it only after the env is set.
    const { WorkersModule } = await import('../src/workers.module');
    // This suite proves HTTP wiring only: no Postgres, so the DataSource and the relay store are stubbed.
    // The relay itself is covered against a real database in the outbox-relay integration spec.
    const moduleRef = await Test.createTestingModule({ imports: [WorkersModule] })
      .overrideProvider(DataSource)
      // `query` answers the scheduler's boot check (SELECT hashtext($1)) with one row.
      .useValue({ query: jest.fn().mockResolvedValue([{ hash: 1 }]), destroy: jest.fn(), isInitialized: false })
      .overrideProvider(OUTBOX_RELAY_STORE)
      .useValue({
        claimBatch: jest.fn().mockResolvedValue({ acquired: false }),
        backlog: jest.fn().mockResolvedValue({ pendingCount: 0, failedCount: 0, oldestPendingAgeMs: 0, oldestFailedAgeMs: 0 }),
      })
      // The products-index bootstrap needs Elasticsearch and Postgres; it is covered in its own spec.
      .overrideProvider(ProductsIndexBootstrap)
      .useValue({ run: jest.fn().mockResolvedValue('verified') })
      // The search consumers need a broker; their lifecycle is covered in search-consumers.service.spec.ts.
      .overrideProvider(SEARCH_CONSUMERS)
      .useValue([])
      // The FX scheduler would start a cron timer and call the provider; its own spec covers it. The
      // stub registers the job so the scheduler probe reads one registered job, as in production.
      .overrideProvider(FxRateScheduler)
      .useFactory({
        factory: (jobs: JobRegistry) => {
          jobs.register(FX_REFRESH_JOB);
          return { tick: jest.fn() };
        },
        inject: [JobRegistry],
      })
      .overrideProvider(HEALTH_PROBES)
      .useFactory({ factory: build, inject: [WorkerStateRegistry] })
      .compile();
    registry = moduleRef.get(WorkerStateRegistry);
    app = moduleRef.createNestApplication();
    // The same shared wiring main.ts runs: prefix, versioning, pipe, filter, correlation.
    configureApp(app, configureObservability(app));
    await app.init();
    return app.getHttpServer() as App;
  }

  const withState = (replace: Record<string, DependencyProbe> = {}, staleMs = 180000, now?: () => number) =>
    (r: WorkerStateRegistry): DependencyProbe[] => [
      ...dependencies(replace),
      new SchedulerProbe(r, staleMs, now),
      new ConsumersProbe(r),
      new OutboxRelayProbe(r),
    ];

  afterEach(async () => {
    await app?.close();
    app = undefined;
    restoreEnv();
  });

  it('should be 503 on a fresh process: the scheduler has one job and no tick, consumers have not started, both fatal', async () => {
    const http = await boot(withState());

    const res = await request(http).get('/api/v1/health').expect(503);

    expect(res.body).toMatchObject({ statusCode: 503, error: 'SERVICE_UNAVAILABLE', data: { status: 'down' } });
    // The FX job registers itself at boot but has not ticked (hourly cron, 180 s probe window: see #262).
    expect(res.body.data.checks.scheduler).toMatchObject({ state: 'down', fatal: true, reason: 'no tick within WORKERS_SCHEDULER_STALE_MS', registeredJobs: 1, lastTickAt: null });
    expect(res.body.data.checks.consumers).toMatchObject({ state: 'down', fatal: true, reason: 'not started' });
    // The relay registers itself on boot (B) and has not completed a pass yet, so the lock is not held.
    expect(res.body.data.checks.outboxRelay).toMatchObject({ state: 'down', fatal: false, reason: 'advisory lock not held' });
    expect(Object.keys(res.body.data.checks as Record<string, unknown>)).toEqual([
      'postgres',
      'kafka',
      'schemaRegistry',
      'mongodb',
      'elasticsearch',
      'minio',
      'smtp',
      'scheduler',
      'consumers',
      'outboxRelay',
    ]);
    expect(res.headers['x-correlation-id']).toMatch(/^[0-9a-f]{8}-/);
  });

  it('should be 200 ok once the scheduler, consumers and relay register and are healthy', async () => {
    const http = await boot(withState());
    const tick = new Date();
    registry.registerScheduler({ registeredJobs: () => 14, lastTickAt: () => tick });
    registry.registerConsumerGroup({ group: 'platform.audit', assignedPartitions: () => 1, lastEventAt: () => undefined });
    registry.registerRelay({ lockHeld: () => true, backlog: () => Promise.resolve({ pendingCount: 0, oldestPendingAgeMs: 0, failedCount: 0, oldestFailedAgeMs: 0 }) });

    const res = await request(http).get('/api/v1/health').expect(200);

    expect(res.body.data.status).toBe('ok');
    expect(res.body.data.checks.scheduler).toEqual({ state: 'up', fatal: true, registeredJobs: 14, lastTickAt: tick.toISOString() });
    expect(res.body.data.checks.consumers).toEqual({
      state: 'up',
      fatal: true,
      groups: [{ group: 'platform.audit', assignedPartitions: 1, lastEventAt: null }],
    });
    expect(res.body.data.checks.outboxRelay).toEqual({ state: 'up', fatal: false, lockHeld: true, pendingCount: 0, oldestPendingAgeMs: 0, failedCount: 0, oldestFailedAgeMs: 0 });
  });

  it('should be 200 degraded when the relay lock is not held, then 503 when the scheduler goes stale', async () => {
    let now = Date.now();
    const http = await boot(withState({}, 1000, () => now));
    const tick = new Date(now);
    registry.registerScheduler({ registeredJobs: () => 2, lastTickAt: () => tick });
    registry.registerConsumerGroup({ group: 'g', assignedPartitions: () => 1, lastEventAt: () => undefined });
    registry.registerRelay({ lockHeld: () => false, backlog: () => Promise.resolve({ pendingCount: 1842, oldestPendingAgeMs: 92000, failedCount: 0, oldestFailedAgeMs: 0 }) });

    const degraded = await request(http).get('/api/v1/health').expect(200);
    now += 5000;
    const stale = await request(http).get('/api/v1/health').expect(503);

    expect(degraded.body.data.status).toBe('degraded');
    expect(degraded.body.data.checks.outboxRelay).toMatchObject({
      state: 'down',
      lockHeld: false,
      pendingCount: 1842,
      reason: 'advisory lock not held',
    });
    expect(stale.body.data.checks.scheduler).toMatchObject({ state: 'down', reason: 'no tick within WORKERS_SCHEDULER_STALE_MS' });
  });

  it('should be 503 when a consumer group holds no partition', async () => {
    const http = await boot(withState());
    registry.registerScheduler({ registeredJobs: () => 1, lastTickAt: () => new Date() });
    registry.registerConsumerGroup({ group: 'stopped.group', assignedPartitions: () => 0, lastEventAt: () => undefined });
    registry.registerRelay({ lockHeld: () => true, backlog: () => Promise.resolve({ pendingCount: 0, oldestPendingAgeMs: 0, failedCount: 0, oldestFailedAgeMs: 0 }) });

    const res = await request(http).get('/api/v1/health').expect(503);

    expect(res.body.data.checks.consumers).toMatchObject({ state: 'down', reason: 'no partition assigned: stopped.group' });
  });

  it('should be 503 when Kafka is down (fatal on workers, unlike api) without leaking the address', async () => {
    const http = await boot(withState({ kafka: down('kafka', true) }));

    const res = await request(http).get('/api/v1/health').expect(503);

    expect(res.body.data.checks.kafka).toEqual({ state: 'down', fatal: true, reason: 'connect ECONNREFUSED' });
    expect(JSON.stringify(res.body)).not.toContain('10.0.0.9');
  });

  it('should treat a hung non-fatal probe as down with reason timeout, never hanging the request', async () => {
    const http = await boot(withState({ minio: hang('minio', false) }));
    registry.registerScheduler({ registeredJobs: () => 1, lastTickAt: () => new Date() });
    registry.registerConsumerGroup({ group: 'g', assignedPartitions: () => 1, lastEventAt: () => undefined });
    registry.registerRelay({ lockHeld: () => true, backlog: () => Promise.resolve({ pendingCount: 0, oldestPendingAgeMs: 0, failedCount: 0, oldestFailedAgeMs: 0 }) });

    const res = await request(http).get('/api/v1/health').expect(200);

    expect(res.body.data.status).toBe('degraded');
    expect(res.body.data.checks.minio).toEqual({ state: 'down', fatal: false, reason: 'timeout' });
  });

  it('should have no unversioned alias and a NOT_FOUND envelope for it', async () => {
    const http = await boot(withState());

    const res = await request(http).get('/health').expect(404);
    await request(http).get('/api/health').expect(404);

    expect(res.body).toMatchObject({ statusCode: 404, error: 'NOT_FOUND' });
  });

  it('should serve no CORS headers: workers has no browser clients', async () => {
    const http = await boot(withState());

    const res = await request(http).get('/api/v1/health').set('Origin', 'http://localhost:4200').expect(503);

    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('workers env', () => {
  it('should default PORT_WORKERS to 3001, the health budget and the scheduler stale window', () => {
    expect(workersEnvSchema.validate(buildWorkersTestEnv()).value).toMatchObject({
      PORT_WORKERS: 3001,
      HEALTH_PROBE_TIMEOUT_MS: 2000,
      HEALTH_TOTAL_TIMEOUT_MS: 5000,
      WORKERS_SCHEDULER_STALE_MS: 180000,
    });
    expect(WORKERS_ENV_FILE_PATHS).toEqual(['apps/workers/.env', '.env']);
  });

  it.each(WORKERS_REQUIRED_VARS)('should fail validation when %s is missing', (name) => {
    const env = buildWorkersTestEnv();
    delete env[name];

    const { error } = workersEnvSchema.validate(env, WORKERS_ENV_VALIDATION_OPTIONS);

    expect(error?.details.map((d) => d.path[0])).toContain(name);
  });

  it('should list every missing variable at once (abortEarly false)', () => {
    const { error } = workersEnvSchema.validate({}, WORKERS_ENV_VALIDATION_OPTIONS);

    expect(error?.details.map((d) => d.path[0])).toEqual(expect.arrayContaining([...WORKERS_REQUIRED_VARS]));
  });

  it('should validate the checked-in .env.example as a complete, bootable environment', () => {
    const parsed: Record<string, string> = {};
    for (const line of readFileSync(join(__dirname, '..', '.env.example'), 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      const eq = trimmed.indexOf('=');
      if (trimmed.length > 0 && !trimmed.startsWith('#') && eq > 0) {
        parsed[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
      }
    }

    expect(workersEnvSchema.validate(parsed, WORKERS_ENV_VALIDATION_OPTIONS).error).toBeUndefined();
    expect(parsed).toHaveProperty('HEALTH_PROBE_TIMEOUT_MS');
    expect(parsed).toHaveProperty('WORKERS_SCHEDULER_STALE_MS');
  });

  it('should reject a malformed broker list', () => {
    expect(workersEnvSchema.validate(buildWorkersTestEnv({ KAFKA_BROKERS: 'no-port' })).error).toBeDefined();
  });
});
