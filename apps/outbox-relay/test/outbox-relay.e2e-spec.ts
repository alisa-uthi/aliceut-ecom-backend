import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';

import { HEALTH_PROBES, OUTBOX_RELAY_STORE, OutboxRelayProbe, WorkerStateRegistry, type DependencyProbe } from '@lib/platform';
import { configureApp, configureObservability } from '@lib/shared';

import { applyTestEnv, buildOutboxRelayTestEnv } from '../../../tools/test-env';
import {
  OUTBOX_RELAY_ENV_FILE_PATHS,
  OUTBOX_RELAY_ENV_VALIDATION_OPTIONS,
  OUTBOX_RELAY_REQUIRED_VARS,
  outboxRelayAppEnvSchema,
} from '../src/config/env.validation';

const up = (name: string, fatal: boolean): DependencyProbe => ({ name, fatal, check: () => Promise.resolve(undefined) });
const down = (name: string, fatal: boolean): DependencyProbe => ({
  name,
  fatal,
  check: () =>
    Promise.reject(Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:9092'), { code: 'ECONNREFUSED', syscall: 'connect' })),
});
const hang = (name: string, fatal: boolean): DependencyProbe => ({ name, fatal, check: () => new Promise<never>(() => undefined) });

/** The dependency half of the relay checks, with the fatal flags of health.md. */
function dependencies(replace: Record<string, DependencyProbe> = {}): DependencyProbe[] {
  const spec: Array<[string, boolean]> = [
    ['postgres', true],
    ['kafka', true],
    ['schemaRegistry', true],
  ];
  return spec.map(([name, fatal]) => replace[name] ?? up(name, fatal));
}

describe('outbox-relay health (integration, fake probes)', () => {
  let restoreEnv: () => void;
  let app: INestApplication | undefined;
  let registry: WorkerStateRegistry;

  /** Boots the real OutboxRelayAppModule with the dependency probes faked; state probes read the real registry. */
  async function boot(build: (registry: WorkerStateRegistry) => DependencyProbe[]): Promise<App> {
    restoreEnv = applyTestEnv(buildOutboxRelayTestEnv({ HEALTH_PROBE_TIMEOUT_MS: '150', HEALTH_TOTAL_TIMEOUT_MS: '400', HEALTH_CACHE_MS: '0' }));
    // ConfigModule.forRoot validates when the module file is evaluated, so load it only after the env is set.
    const { OutboxRelayAppModule } = await import('../src/outbox-relay.module');
    // This suite proves HTTP wiring only: no Postgres, so the DataSource and the relay store are stubbed.
    // The relay itself is covered against a real database in the outbox-relay integration spec.
    const moduleRef = await Test.createTestingModule({ imports: [OutboxRelayAppModule] })
      .overrideProvider(DataSource)
      .useValue({ query: jest.fn().mockResolvedValue([{ hash: 1 }]), destroy: jest.fn(), isInitialized: false })
      .overrideProvider(OUTBOX_RELAY_STORE)
      .useValue({
        claimBatch: jest.fn().mockResolvedValue({ acquired: false }),
        backlog: jest.fn().mockResolvedValue({ pendingCount: 0, failedCount: 0, oldestPendingAgeMs: 0, oldestFailedAgeMs: 0 }),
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

  const withState = (replace: Record<string, DependencyProbe> = {}) =>
    (r: WorkerStateRegistry): DependencyProbe[] => [
      ...dependencies(replace),
      new OutboxRelayProbe(r),
    ];

  afterEach(async () => {
    await app?.close();
    app = undefined;
    restoreEnv();
  });

  const healthyBacklog = { pendingCount: 0, oldestPendingAgeMs: 0, failedCount: 0, oldestFailedAgeMs: 0 };

  it('should be 200 degraded on a fresh process: the relay holds no lock until its first pass (non-fatal)', async () => {
    const http = await boot(withState());

    const res = await request(http).get('/api/v1/health').expect(200);

    expect(res.body.data.status).toBe('degraded');
    expect(res.body.data.checks.outboxRelay).toMatchObject({ state: 'down', fatal: false, reason: 'advisory lock not held' });
    expect(Object.keys(res.body.data.checks as Record<string, unknown>)).toEqual(['postgres', 'kafka', 'schemaRegistry', 'outboxRelay']);
    expect(res.headers['x-correlation-id']).toMatch(/^[0-9a-f]{8}-/);
  });

  it('should be 200 ok once the relay holds the lock with an empty backlog', async () => {
    const http = await boot(withState());
    registry.registerRelay({ lockHeld: () => true, backlog: () => Promise.resolve(healthyBacklog) });

    const res = await request(http).get('/api/v1/health').expect(200);

    expect(res.body.data.status).toBe('ok');
    expect(res.body.data.checks.outboxRelay).toEqual({ state: 'up', fatal: false, lockHeld: true, ...healthyBacklog });
  });

  it('should be 200 degraded when the relay lock is not held, reporting the backlog', async () => {
    const http = await boot(withState());
    registry.registerRelay({ lockHeld: () => false, backlog: () => Promise.resolve({ ...healthyBacklog, pendingCount: 1842, oldestPendingAgeMs: 92000 }) });

    const degraded = await request(http).get('/api/v1/health').expect(200);

    expect(degraded.body.data.status).toBe('degraded');
    expect(degraded.body.data.checks.outboxRelay).toMatchObject({ state: 'down', lockHeld: false, pendingCount: 1842, reason: 'advisory lock not held' });
  });

  it('should be 503 when Kafka is down (fatal for the relay) without leaking the address', async () => {
    const http = await boot(withState({ kafka: down('kafka', true) }));

    const res = await request(http).get('/api/v1/health').expect(503);

    expect(res.body.data.checks.kafka).toEqual({ state: 'down', fatal: true, reason: 'connect ECONNREFUSED' });
    expect(JSON.stringify(res.body)).not.toContain('10.0.0.9');
  });

  it('should treat a hung probe as down with reason timeout, never hanging the request', async () => {
    const http = await boot(withState({ schemaRegistry: hang('schemaRegistry', true) }));
    registry.registerRelay({ lockHeld: () => true, backlog: () => Promise.resolve(healthyBacklog) });

    const res = await request(http).get('/api/v1/health').expect(503);

    expect(res.body.data.checks.schemaRegistry).toEqual({ state: 'down', fatal: true, reason: 'timeout' });
  });

  it('should have no unversioned alias and a NOT_FOUND envelope for it', async () => {
    const http = await boot(withState());

    const res = await request(http).get('/health').expect(404);
    await request(http).get('/api/health').expect(404);

    expect(res.body).toMatchObject({ statusCode: 404, error: 'NOT_FOUND' });
  });

  it('should serve no CORS headers: the relay has no browser clients', async () => {
    const http = await boot(withState());

    const res = await request(http).get('/api/v1/health').set('Origin', 'http://localhost:4200').expect(200);

    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('outbox-relay env', () => {
  it('should default PORT_OUTBOX_RELAY to 3003, the health budget', () => {
    expect(outboxRelayAppEnvSchema.validate(buildOutboxRelayTestEnv()).value).toMatchObject({
      PORT_OUTBOX_RELAY: 3003,
      HEALTH_PROBE_TIMEOUT_MS: 2000,
      HEALTH_TOTAL_TIMEOUT_MS: 5000,
    });
    expect(OUTBOX_RELAY_ENV_FILE_PATHS).toEqual(['apps/outbox-relay/.env', '.env']);
  });

  it.each(OUTBOX_RELAY_REQUIRED_VARS)('should fail validation when %s is missing', (name) => {
    const env = buildOutboxRelayTestEnv();
    delete env[name];

    const { error } = outboxRelayAppEnvSchema.validate(env, OUTBOX_RELAY_ENV_VALIDATION_OPTIONS);

    expect(error?.details.map((d) => d.path[0])).toContain(name);
  });

  it('should list every missing variable at once (abortEarly false)', () => {
    const { error } = outboxRelayAppEnvSchema.validate({}, OUTBOX_RELAY_ENV_VALIDATION_OPTIONS);

    expect(error?.details.map((d) => d.path[0])).toEqual(expect.arrayContaining([...OUTBOX_RELAY_REQUIRED_VARS]));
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

    expect(outboxRelayAppEnvSchema.validate(parsed, OUTBOX_RELAY_ENV_VALIDATION_OPTIONS).error).toBeUndefined();
    expect(parsed).toHaveProperty('HEALTH_PROBE_TIMEOUT_MS');
  });

  it('should reject a malformed broker list', () => {
    expect(outboxRelayAppEnvSchema.validate(buildOutboxRelayTestEnv({ KAFKA_BROKERS: 'no-port' })).error).toBeDefined();
  });
});
