import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

import { configureApp, configureObservability } from '@lib/shared';

import { WORKERS_ENV_FILE_PATHS, workersEnvSchema } from '../src/config/env.validation';
import { WorkersModule } from '../src/workers.module';

describe('workers health (integration)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['LOG_LEVEL'] = 'fatal';
    const moduleRef = await Test.createTestingModule({ imports: [WorkersModule] }).compile();
    app = moduleRef.createNestApplication();
    // The same shared wiring main.ts runs: prefix, versioning, pipe, filter, correlation.
    configureApp(app, configureObservability(app));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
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

  it('should default PORT_WORKERS to 3001, require NODE_ENV and read the workers env files', () => {
    expect(workersEnvSchema.validate({ NODE_ENV: 'test' }).value).toMatchObject({ PORT_WORKERS: 3001 });
    expect(workersEnvSchema.validate({}).error?.message).toContain('NODE_ENV');
    expect(WORKERS_ENV_FILE_PATHS).toEqual(['apps/workers/.env', '.env']);
  });
});
