import { Controller, Get, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';

import { configureApp, configureObservability, TOKEN_REVOCATION_STORE } from '@lib/shared';

import { applyTestEnv, buildApiTestEnv, NO_DATABASE } from '../../../tools/test-env';

/** A route nobody marked @SkipJwtAuth(): protected by default, which is the whole point of a global guard. */
@Controller('unmarked')
class UnmarkedController {
  @Get()
  secret(): { ok: true } {
    return { ok: true };
  }
}

/**
 * The real AppModule exactly as apps/api composes it (real JwtAuthGuard as APP_GUARD, every domain module mounted), with
 * only the database and the Redis revocation store stubbed. Public routes of every module must stay anonymous; a route
 * with no marker must answer 401.
 */
describe('global JwtAuthGuard as apps/api composes it', () => {
  let app: INestApplication;
  let restoreEnv: () => void;
  const http = (): App => app.getHttpServer() as App;

  beforeAll(async () => {
    restoreEnv = applyTestEnv(buildApiTestEnv({ HEALTH_CACHE_MS: '0' }));
    const { AppModule } = await import('../src/app.module');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule], controllers: [UnmarkedController] })
      .overrideProvider(DataSource)
      .useValue(NO_DATABASE)
      .overrideProvider(TOKEN_REVOCATION_STORE)
      .useValue({ getRevokeBefore: () => Promise.resolve(null) })
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app, configureObservability(app));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    restoreEnv();
  });

  it('should answer 401 on a route nobody marked public, with the generic message', async () => {
    const res = await request(http()).get('/api/v1/unmarked').expect(401);

    expect(res.body).toMatchObject({ statusCode: 401, error: 'UNAUTHORIZED' });
  });

  it('should answer 401 on logout-all without a token', async () => {
    await request(http()).post('/api/v1/auth/logout-all').expect(401);
  });

  it.each([
    ['health', 'GET', '/api/v1/health'],
    ['catalog categories', 'GET', '/api/v1/catalog/categories'],
    ['catalog product', 'GET', '/api/v1/catalog/products/019b0000-0000-7000-8000-000000000010'],
    ['search', 'GET', '/api/v1/search/products?q=phone'],
    ['pricing', 'GET', '/api/v1/pricing/offers/019b0000-0000-7000-8000-000000000041/effective-price'],
    ['login', 'POST', '/api/v1/auth/login'],
    ['refresh', 'POST', '/api/v1/auth/refresh'],
    ['logout', 'POST', '/api/v1/auth/logout'],
  ])('should let the %s route past the guard with no credentials: never 401 from the guard', async (_name, method, path) => {
    const res = await request(http())[method === 'GET' ? 'get' : 'post'](path);

    // The handler (or its stubbed database) may fail, but the global guard must not be what answers.
    expect(res.body?.message).not.toBe('Authentication required.');
    expect(res.body?.message).not.toBe('Invalid or expired token.');
  });
});
