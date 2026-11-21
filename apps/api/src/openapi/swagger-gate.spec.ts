import { Controller, Get, VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

import { ApiModuleTag } from '@lib/shared';

import { createOpenApiDocument, setupSwaggerUnlessProduction, shouldServeSwaggerUi } from './openapi';

@ApiModuleTag('Platform')
@Controller('ping')
class PingController {
  @Get()
  ping(): { ok: boolean } {
    return { ok: true };
  }
}

async function buildApp(): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ controllers: [PingController] }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  return app;
}

describe('shouldServeSwaggerUi (C6)', () => {
  it.each([
    ['production', false],
    ['development', true],
    ['test', true],
    [undefined, true],
  ])('should answer for NODE_ENV=%s', (env, expected) => {
    expect(shouldServeSwaggerUi(env)).toBe(expected);
  });
});

describe('setupSwaggerUnlessProduction (C6)', () => {
  let app: INestApplication;

  afterEach(async () => {
    await app.close();
  });

  it('should NOT serve Swagger UI nor its JSON in production', async () => {
    app = await buildApp();

    const served = setupSwaggerUnlessProduction(app, 'production');
    await app.init();

    expect(served).toBeUndefined();
    await request(app.getHttpServer() as App).get('/api/docs').expect(404);
    await request(app.getHttpServer() as App).get('/api/docs-json').expect(404);
  });

  it('should serve Swagger UI outside production', async () => {
    app = await buildApp();

    const served = setupSwaggerUnlessProduction(app, 'development');
    await app.init();

    expect(served?.openapi).toBeDefined();
    const ui = await request(app.getHttpServer() as App).get('/api/docs').expect(200);
    expect(ui.text).toContain('swagger-ui');
  });

  it('should leave the OpenAPI generator working in production, since it never serves anything', async () => {
    app = await buildApp();
    setupSwaggerUnlessProduction(app, 'production');
    await app.init();

    const document = createOpenApiDocument(app);

    expect(Object.keys(document.paths)).toContain('/api/v1/ping');
  });
});
