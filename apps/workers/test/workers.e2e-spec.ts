import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

import { workersEnvSchema } from '../src/config/env.validation';
import { WorkersModule } from '../src/workers.module';

describe('workers health (integration)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['LOG_LEVEL'] = 'fatal';
    const moduleRef = await Test.createTestingModule({ imports: [WorkersModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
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

  it('should have no unversioned alias', async () => {
    await request(app.getHttpServer() as App).get('/health').expect(404);
    await request(app.getHttpServer() as App).get('/api/health').expect(404);
  });

  it('should default PORT_WORKERS to 3001 and require NODE_ENV', () => {
    expect(workersEnvSchema.validate({ NODE_ENV: 'test' }).value).toMatchObject({ PORT_WORKERS: 3001 });
    expect(workersEnvSchema.validate({}).error?.message).toContain('NODE_ENV');
  });
});
