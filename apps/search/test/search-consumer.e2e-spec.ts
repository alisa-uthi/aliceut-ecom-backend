import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';

import { ConsumersProbe, HEALTH_PROBES, WorkerStateRegistry, type DependencyProbe } from '@lib/platform';
import { GROUP_CONSUMERS } from '@lib/platform/consumer';
import { configureApp, configureObservability } from '@lib/shared';

import { applyTestEnv, buildSearchConsumerTestEnv } from '../../../tools/test-env';
import {
  SEARCH_CONSUMER_ENV_FILE_PATHS,
  SEARCH_CONSUMER_ENV_VALIDATION_OPTIONS,
  SEARCH_CONSUMER_REQUIRED_VARS,
  searchConsumerEnvSchema,
} from '../src/config/env.validation';
import { ProductsIndexBootstrap } from '../src/index/products-index.bootstrap';

const up = (name: string, fatal: boolean): DependencyProbe => ({ name, fatal, check: () => Promise.resolve(undefined) });
const down = (name: string, fatal: boolean): DependencyProbe => ({
  name,
  fatal,
  check: () =>
    Promise.reject(Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:9092'), { code: 'ECONNREFUSED', syscall: 'connect' })),
});
const hang = (name: string, fatal: boolean): DependencyProbe => ({ name, fatal, check: () => new Promise<never>(() => undefined) });

/** The dependency half of the consumer checks, with the fatal flags of HealthModule.forConsumer. */
function dependencies(replace: Record<string, DependencyProbe> = {}): DependencyProbe[] {
  const spec: Array<[string, boolean]> = [
    ['postgres', true],
    ['kafka', true],
    ['schemaRegistry', true],
    ['elasticsearch', true],
  ];
  return spec.map(([name, fatal]) => replace[name] ?? up(name, fatal));
}

describe('search consumer health (integration, fake probes)', () => {
  let restoreEnv: () => void;
  let app: INestApplication | undefined;
  let registry: WorkerStateRegistry;
  let bootstrap: { run: jest.Mock };

  /** Boots the real offer-changed consumer module with the dependency probes faked; state probes read the real registry. */
  async function boot(build: (registry: WorkerStateRegistry) => DependencyProbe[]): Promise<App> {
    restoreEnv = applyTestEnv(buildSearchConsumerTestEnv({ HEALTH_PROBE_TIMEOUT_MS: '150', HEALTH_TOTAL_TIMEOUT_MS: '400', HEALTH_CACHE_MS: '0' }));
    // ConfigModule.forRoot validates when the module file is evaluated, so load it only after the env is set.
    const { SearchConsumerModule } = await import('../src/consumers/search-consumer.module');
    const { offerChangedConsumer } = await import('../src/consumers/offer-changed/offer-changed.consumer');
    bootstrap = { run: jest.fn().mockResolvedValue('verified') };
    // This suite proves HTTP wiring only: no Postgres, so the DataSource is stubbed.
    const moduleRef = await Test.createTestingModule({ imports: [SearchConsumerModule.register(offerChangedConsumer)] })
      .overrideProvider(DataSource)
      .useValue({ query: jest.fn().mockResolvedValue([{ hash: 1 }]), destroy: jest.fn(), isInitialized: false })
      // The products-index bootstrap needs Elasticsearch and Postgres; it is covered in its own spec.
      .overrideProvider(ProductsIndexBootstrap)
      .useValue(bootstrap)
      // The group consumer needs a broker; its lifecycle is covered in group-consumers.service.spec.ts.
      .overrideProvider(GROUP_CONSUMERS)
      .useValue([])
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
    (r: WorkerStateRegistry): DependencyProbe[] => [...dependencies(replace), new ConsumersProbe(r)];

  afterEach(async () => {
    await app?.close();
    app = undefined;
    restoreEnv();
  });

  it('should run the products index bootstrap once at start-up, before the consumer starts', async () => {
    await boot(withState());

    expect(bootstrap.run).toHaveBeenCalledTimes(1);
  });

  it('should be 503 on a fresh process: the consumer has not started (fatal)', async () => {
    const http = await boot(withState());

    const res = await request(http).get('/api/v1/health').expect(503);

    expect(res.body).toMatchObject({ statusCode: 503, error: 'SERVICE_UNAVAILABLE', data: { status: 'down' } });
    expect(res.body.data.checks.consumers).toMatchObject({ state: 'down', fatal: true, reason: 'not started' });
    expect(Object.keys(res.body.data.checks as Record<string, unknown>)).toEqual([
      'postgres',
      'kafka',
      'schemaRegistry',
      'elasticsearch',
      'consumers',
    ]);
    expect(res.headers['x-correlation-id']).toMatch(/^[0-9a-f]{8}-/);
  });

  it('should be 200 ok once the consumer registers and is healthy', async () => {
    const http = await boot(withState());
    registry.registerConsumerGroup({ group: 'search.offer-changed', assignedPartitions: () => 1, lastEventAt: () => undefined });

    const res = await request(http).get('/api/v1/health').expect(200);

    expect(res.body.data.status).toBe('ok');
    expect(res.body.data.checks.consumers).toEqual({
      state: 'up',
      fatal: true,
      groups: [{ group: 'search.offer-changed', assignedPartitions: 1, lastEventAt: null }],
    });
    expect(res.body.data.checks).not.toHaveProperty('outboxRelay');
  });

  it('should be 503 when the consumer group holds no partition', async () => {
    const http = await boot(withState());
    registry.registerConsumerGroup({ group: 'stopped.group', assignedPartitions: () => 0, lastEventAt: () => undefined });

    const res = await request(http).get('/api/v1/health').expect(503);

    expect(res.body.data.checks.consumers).toMatchObject({ state: 'down', reason: 'no partition assigned: stopped.group' });
  });

  it('should be 503 when Kafka is down (fatal) without leaking the address', async () => {
    const http = await boot(withState({ kafka: down('kafka', true) }));

    const res = await request(http).get('/api/v1/health').expect(503);

    expect(res.body.data.checks.kafka).toEqual({ state: 'down', fatal: true, reason: 'connect ECONNREFUSED' });
    expect(JSON.stringify(res.body)).not.toContain('10.0.0.9');
  });

  it('should be 503 when Elasticsearch is down: the consumer writes it, so it is fatal here', async () => {
    const http = await boot(withState({ elasticsearch: down('elasticsearch', true) }));
    registry.registerConsumerGroup({ group: 'g', assignedPartitions: () => 1, lastEventAt: () => undefined });

    const res = await request(http).get('/api/v1/health').expect(503);

    expect(res.body.data.checks.elasticsearch).toMatchObject({ state: 'down', fatal: true });
  });

  it('should treat a hung probe as down with reason timeout, never hanging the request', async () => {
    const http = await boot(withState({ schemaRegistry: hang('schemaRegistry', true) }));
    registry.registerConsumerGroup({ group: 'g', assignedPartitions: () => 1, lastEventAt: () => undefined });

    const res = await request(http).get('/api/v1/health').expect(503);

    expect(res.body.data.checks.schemaRegistry).toEqual({ state: 'down', fatal: true, reason: 'timeout' });
  });

  it('should have no unversioned alias and a NOT_FOUND envelope for it', async () => {
    const http = await boot(withState());

    const res = await request(http).get('/health').expect(404);
    await request(http).get('/api/health').expect(404);

    expect(res.body).toMatchObject({ statusCode: 404, error: 'NOT_FOUND' });
  });

  it('should serve no CORS headers: a consumer has no browser clients', async () => {
    const http = await boot(withState());

    const res = await request(http).get('/api/v1/health').set('Origin', 'http://localhost:4200').expect(503);

    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('search consumer env', () => {
  const schema = searchConsumerEnvSchema('aliceut-search-test');

  it('should default PORT to 3010, the health budget', () => {
    expect(schema.validate(buildSearchConsumerTestEnv()).value).toMatchObject({
      PORT: 3010,
      HEALTH_PROBE_TIMEOUT_MS: 2000,
      HEALTH_TOTAL_TIMEOUT_MS: 5000,
    });
    expect(SEARCH_CONSUMER_ENV_FILE_PATHS).toEqual(['apps/search/.env', '.env']);
  });

  it.each(SEARCH_CONSUMER_REQUIRED_VARS)('should fail validation when %s is missing', (name) => {
    const env = buildSearchConsumerTestEnv();
    delete env[name];

    const { error } = schema.validate(env, SEARCH_CONSUMER_ENV_VALIDATION_OPTIONS);

    expect(error?.details.map((d) => d.path[0])).toContain(name);
  });

  it('should list every missing variable at once (abortEarly false)', () => {
    const { error } = schema.validate({}, SEARCH_CONSUMER_ENV_VALIDATION_OPTIONS);

    expect(error?.details.map((d) => d.path[0])).toEqual(expect.arrayContaining([...SEARCH_CONSUMER_REQUIRED_VARS]));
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

    expect(schema.validate(parsed, SEARCH_CONSUMER_ENV_VALIDATION_OPTIONS).error).toBeUndefined();
    expect(parsed).toHaveProperty('HEALTH_PROBE_TIMEOUT_MS');
  });

  it('should reject a malformed broker list', () => {
    expect(schema.validate(buildSearchConsumerTestEnv({ KAFKA_BROKERS: 'no-port' })).error).toBeDefined();
  });
});
