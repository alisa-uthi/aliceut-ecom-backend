import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';

import { HEALTH_PROBES, type DependencyProbe } from '@lib/platform';
import { configureApp, configureObservability } from '@lib/shared';

import { applyTestEnv, buildApiTestEnv, NO_DATABASE } from '../../../tools/test-env';

type Behaviour = 'up' | 'down' | 'hang' | 'leak';

function fake(name: string, fatal: boolean, behaviour: Behaviour): DependencyProbe {
  return {
    name,
    fatal,
    check: () => {
      switch (behaviour) {
        case 'up':
          return Promise.resolve(undefined);
        case 'hang':
          return new Promise<never>(() => undefined);
        case 'leak':
          return Promise.reject(new Error('auth failed for postgres://aliceut_app:s3cret@db:5432/aliceut'));
        case 'down':
          return Promise.reject(Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:9200'), { code: 'ECONNREFUSED', syscall: 'connect' }));
      }
    },
  };
}

/** The seven api dependencies of health.md, in spec order, each with its spec fatal flag. */
function probes(overrides: Partial<Record<string, Behaviour>> = {}): DependencyProbe[] {
  const spec: Array<[string, boolean]> = [
    ['postgres', true],
    ['redis', true],
    ['mongodb', false],
    ['elasticsearch', false],
    ['kafka', false],
    ['schemaRegistry', false],
    ['minio', false],
  ];
  return spec.map(([name, fatal]) => fake(name, fatal, overrides[name] ?? 'up'));
}

describe('GET /api/v1/health (integration, fake probes)', () => {
  let restoreEnv: () => void;
  const apps: INestApplication[] = [];

  async function boot(list: DependencyProbe[], env: Record<string, string> = {}): Promise<App> {
    restoreEnv = applyTestEnv(buildApiTestEnv({ HEALTH_PROBE_TIMEOUT_MS: '150', HEALTH_TOTAL_TIMEOUT_MS: '400', HEALTH_CACHE_MS: '0', ...env }));
    // ConfigModule validates when the module file is evaluated, so load it only after the env is set.
    const { AppModule } = await import('../src/app.module');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DataSource)
      .useValue(NO_DATABASE)
      .overrideProvider(HEALTH_PROBES)
      .useValue(list)
      .compile();
    const app = moduleRef.createNestApplication();
    configureApp(app, configureObservability(app), { allowedOrigins: 'http://localhost:4200' });
    await app.init();
    apps.push(app);
    return app.getHttpServer() as App;
  }

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
    restoreEnv();
  });

  it('should answer 200 ok with every check up and the fatal flags of the spec, without credentials', async () => {
    const http = await boot(probes());

    const res = await request(http).get('/api/v1/health').expect(200);

    expect(res.body).toEqual({
      data: {
        status: 'ok',
        checks: {
          postgres: { state: 'up', fatal: true },
          redis: { state: 'up', fatal: true },
          mongodb: { state: 'up', fatal: false },
          elasticsearch: { state: 'up', fatal: false },
          kafka: { state: 'up', fatal: false },
          schemaRegistry: { state: 'up', fatal: false },
          minio: { state: 'up', fatal: false },
        },
      },
    });
    expect(res.headers['x-correlation-id']).toBeDefined();
  });

  it('should answer 200 degraded when a non-fatal dependency is down, with the safe reason', async () => {
    const http = await boot(probes({ elasticsearch: 'down' }));

    const res = await request(http).get('/api/v1/health').expect(200);

    expect(res.body.data.status).toBe('degraded');
    expect(res.body.data.checks.elasticsearch).toEqual({ state: 'down', fatal: false, reason: 'connect ECONNREFUSED' });
    expect(JSON.stringify(res.body)).not.toContain('10.0.0.9');
  });

  it('should answer 503 with the SERVICE_UNAVAILABLE envelope and the report under data when a fatal check is down', async () => {
    const http = await boot(probes({ redis: 'down' }));

    const res = await request(http).get('/api/v1/health').expect(503);

    expect(res.body).toMatchObject({
      statusCode: 503,
      error: 'SERVICE_UNAVAILABLE',
      message: 'One or more required dependencies are unavailable',
      data: { status: 'down' },
    });
    expect(res.body.data.checks.redis).toEqual({ state: 'down', fatal: true, reason: 'connect ECONNREFUSED' });
    expect(res.body.data.checks.postgres).toEqual({ state: 'up', fatal: true });
    expect(Object.keys(res.body.data.checks as Record<string, unknown>)).toHaveLength(7);
  });

  it('should report a hung probe as down with reason timeout and still answer within the budget', async () => {
    const http = await boot(probes({ postgres: 'hang' }));
    const started = Date.now();

    const res = await request(http).get('/api/v1/health').expect(503);

    expect(res.body.data.checks.postgres).toEqual({ state: 'down', fatal: true, reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('should answer 200 degraded when only a non-fatal probe hangs', async () => {
    const http = await boot(probes({ minio: 'hang' }));

    const res = await request(http).get('/api/v1/health').expect(200);

    expect(res.body.data.status).toBe('degraded');
    expect(res.body.data.checks.minio.reason).toBe('timeout');
  });

  it('should never leak a connection string or credential from a driver error', async () => {
    const http = await boot(probes({ postgres: 'leak' }));

    const res = await request(http).get('/api/v1/health').expect(503);
    const body = JSON.stringify(res.body);

    expect(body).not.toContain('s3cret');
    expect(body).not.toContain('postgres://');
    expect(body).not.toContain('aliceut_app');
  });

  it('should be PUBLIC (no token) and have no unversioned alias', async () => {
    const http = await boot(probes());

    await request(http).get('/api/v1/health').expect(200);
    await request(http).get('/health').expect(404);
    await request(http).get('/api/health').expect(404);
  });
});
