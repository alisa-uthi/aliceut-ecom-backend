import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';

import { OUTBOX_RELAY_STORE } from '@lib/platform';
import { configureApp, configureObservability } from '@lib/shared';

import { applyTestEnv, buildWorkersTestEnv } from '../../../tools/test-env';
import {
  WORKERS_ENV_FILE_PATHS,
  WORKERS_ENV_VALIDATION_OPTIONS,
  WORKERS_REQUIRED_VARS,
  workersEnvSchema,
} from '../src/config/env.validation';

describe('workers health (integration)', () => {
  let app: INestApplication;
  let restoreEnv: () => void;

  beforeAll(async () => {
    restoreEnv = applyTestEnv(buildWorkersTestEnv());
    // ConfigModule.forRoot validates when the module file is evaluated, so load it only after the env is set.
    const { WorkersModule } = await import('../src/workers.module');
    // This suite proves HTTP wiring only: no Postgres, so the DataSource and the relay store are stubbed.
    // The relay itself is covered against a real database in outbox-relay.integration spec.
    const moduleRef = await Test.createTestingModule({ imports: [WorkersModule] })
      .overrideProvider(DataSource)
      .useValue({ query: jest.fn(), destroy: jest.fn(), isInitialized: false })
      .overrideProvider(OUTBOX_RELAY_STORE)
      .useValue({ claimBatch: jest.fn().mockResolvedValue({ acquired: false }), backlog: jest.fn() })
      .compile();
    app = moduleRef.createNestApplication();
    // The same shared wiring main.ts runs: prefix, versioning, pipe, filter, correlation.
    configureApp(app, configureObservability(app));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    restoreEnv();
  });

  it('should answer 200 on /api/v1/health, the compose probe path', async () => {
    const res = await request(app.getHttpServer() as App).get('/api/v1/health').expect(200);

    expect(res.body).toEqual({ data: { status: 'ok' } });
    expect(res.headers['x-correlation-id']).toMatch(/^[0-9a-f]{8}-/);
  });

  it('should have no unversioned alias and a NOT_FOUND envelope for it', async () => {
    const res = await request(app.getHttpServer() as App).get('/health').expect(404);
    await request(app.getHttpServer() as App).get('/api/health').expect(404);

    expect(res.body).toMatchObject({ statusCode: 404, error: 'NOT_FOUND' });
  });

  it('should serve no CORS headers: workers has no browser clients', async () => {
    const res = await request(app.getHttpServer() as App).get('/api/v1/health').set('Origin', 'http://localhost:4200').expect(200);

    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('should default PORT_WORKERS to 3001 and read the workers env files', () => {
    expect(workersEnvSchema.validate(buildWorkersTestEnv()).value).toMatchObject({ PORT_WORKERS: 3001 });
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
  });

  it('should reject a malformed broker list', () => {
    expect(workersEnvSchema.validate(buildWorkersTestEnv({ KAFKA_BROKERS: 'no-port' })).error).toBeDefined();
  });
});
