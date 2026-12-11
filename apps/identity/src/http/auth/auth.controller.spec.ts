import { Global, Module, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

import { RateLimiter } from '@lib/platform/redis';
import { configureApp, configureObservability, ServiceUnavailableError, UnauthorizedError, type JwtClaims } from '@lib/shared';
import { AppLoggerModule } from '@lib/shared';

import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { CookieOriginGuard } from './cookie-origin.guard';
import { IDENTITY_OPTIONS } from '../../config/identity.options';

const SESSION = { body: { accessToken: 'a.b.c', user: { id: 'u1', email: 'x@example.com', fullName: 'X', roles: ['BUYER'], emailVerified: true, accountType: 'B2C' } }, refreshToken: 'r'.repeat(64) };
const COOKIE = 'refreshToken=' + 'c'.repeat(64);

/** Stands in for the JWT guard: attaches claims for a request that carries any Bearer header. */
const fakeGuard = {
  canActivate: (ctx: import('@nestjs/common').ExecutionContext): boolean => {
    const req = ctx.switchToHttp().getRequest<{ headers: Record<string, string>; user?: JwtClaims }>();
    if (req.headers['authorization'] === undefined) {
      const skip = Reflect.getMetadata('aliceut:skip-jwt-auth', ctx.getHandler()) as boolean | undefined;
      if (skip !== true) throw new UnauthorizedError('Authentication required.');
      return true;
    }
    req.user = { sub: 'u1', roles: ['BUYER'], email_verified: true, account_type: 'B2C', seller_kyc_status: null, seller_suspension_status: null, iat: 1, exp: 2 };
    return true;
  },
};

@Global()
@Module({ providers: [{ provide: RateLimiter, useValue: { consume: jest.fn().mockResolvedValue({ allowed: true, limit: 10, remaining: 9, retryAfterSeconds: 60 }) } }], exports: [RateLimiter] })
class FakeRateLimitModule {}

describe('AuthController (HTTP wiring with a fake AuthService)', () => {
  let app: INestApplication;
  const auth = { login: jest.fn(), refresh: jest.fn(), logout: jest.fn(), logoutAll: jest.fn() };
  const http = (): App => app.getHttpServer() as App;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ SERVICE_NAME: 't', LOG_LEVEL: 'fatal' })] }), AppLoggerModule.forRoot(), FakeRateLimitModule],
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: auth },
        { provide: IDENTITY_OPTIONS, useValue: { accessTtlSeconds: 900, refreshTtlSeconds: 604800, allowedOrigins: ['http://localhost:4200'] } },
        CookieOriginGuard,
        { provide: APP_GUARD, useValue: fakeGuard },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, configureObservability(app));
    await app.init();
  });

  afterAll(() => app.close());
  beforeEach(() => jest.clearAllMocks());

  it('should return the session top-level with the refresh token only in the cookie, and pass device metadata', async () => {
    auth.login.mockResolvedValue(SESSION);

    const res = await request(http()).post('/api/v1/auth/login').set('User-Agent', 'jest-agent').send({ email: 'x@example.com', password: 'pw', portal: 'BUYER' }).expect(200);

    expect(res.body).toEqual(SESSION.body);
    expect(JSON.stringify(res.body)).not.toContain(SESSION.refreshToken);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!;
    expect(cookie).toContain(`refreshToken=${SESSION.refreshToken}`);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\/api\/v1\/auth(;|$)/);
    expect(cookie).toMatch(/Max-Age=604800/);
    expect(auth.login).toHaveBeenCalledWith({ email: 'x@example.com', password: 'pw', portal: 'BUYER' }, expect.objectContaining({ userAgent: 'jest-agent' }));
  });

  it('should reject an invalid login body with 400 before reaching the service', async () => {
    await request(http()).post('/api/v1/auth/login').send({ email: 'x@example.com', password: '', portal: 'BUYER' }).expect(400);
    await request(http()).post('/api/v1/auth/login').send({ email: 'x@example.com', password: 'pw' }).expect(400);
    expect(auth.login).not.toHaveBeenCalled();
  });

  it('should read the refresh token from the Cookie header only, and set the replacement', async () => {
    auth.refresh.mockResolvedValue(SESSION);

    const res = await request(http()).post('/api/v1/auth/refresh').set('Cookie', COOKIE).send({ refreshToken: 'in-body' }).expect(200);

    expect(auth.refresh).toHaveBeenCalledWith('c'.repeat(64), expect.anything());
    expect((res.headers['set-cookie'] as unknown as string[])[0]).toContain(`refreshToken=${SESSION.refreshToken}`);
  });

  it('should clear the cookie when a refresh fails', async () => {
    auth.refresh.mockRejectedValue(new UnauthorizedError('Invalid refresh token'));

    const res = await request(http()).post('/api/v1/auth/refresh').expect(401);

    expect((res.headers['set-cookie'] as unknown as string[])[0]).toMatch(/^refreshToken=;.*Path=\/api\/v1\/auth/);
    expect(res.body.error).toBe('UNAUTHORIZED');
  });

  it('should clear the cookie on a 401 refresh but keep it on a 503, which says nothing about the token', async () => {
    auth.refresh.mockRejectedValue(new ServiceUnavailableError());

    const res = await request(http()).post('/api/v1/auth/refresh').set('Cookie', COOKIE).expect(503);

    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('should answer 403 for a refresh whose Origin is not allowed, without reaching the service, and allow a listed or absent Origin', async () => {
    auth.refresh.mockResolvedValue(SESSION);

    await request(http()).post('/api/v1/auth/refresh').set('Origin', 'https://evil.example').set('Cookie', COOKIE).expect(403);
    expect(auth.refresh).not.toHaveBeenCalled();
    await request(http()).post('/api/v1/auth/refresh').set('Origin', 'http://localhost:4200').set('Cookie', COOKIE).expect(200);
    await request(http()).post('/api/v1/auth/refresh').set('Cookie', COOKIE).expect(200);
  });

  it('should log out from the refresh cookie alone, with NO access token, and clear the cookie with 204', async () => {
    auth.logout.mockResolvedValue(undefined);

    const res = await request(http()).post('/api/v1/auth/logout').set('Cookie', COOKIE).expect(204);

    expect(auth.logout).toHaveBeenCalledWith('c'.repeat(64));
    expect((res.headers['set-cookie'] as unknown as string[])[0]).toMatch(/^refreshToken=;.*Path=\/api\/v1\/auth/);
  });

  it('should treat logout without a cookie as a no-op 204', async () => {
    auth.logout.mockResolvedValue(undefined);

    await request(http()).post('/api/v1/auth/logout').expect(204);

    expect(auth.logout).toHaveBeenCalledWith(undefined);
  });

  it('should answer 403 for a logout whose Origin is not allowed, without revoking anything', async () => {
    await request(http()).post('/api/v1/auth/logout').set('Origin', 'https://evil.example').set('Cookie', COOKIE).expect(403);

    expect(auth.logout).not.toHaveBeenCalled();
  });

  it('should keep logout-all behind the access token guard', async () => {
    await request(http()).post('/api/v1/auth/logout-all').expect(401);
  });

  it('should wrap the logout-all count in data', async () => {
    auth.logoutAll.mockResolvedValue({ sessionsRevoked: 2 });

    const res = await request(http()).post('/api/v1/auth/logout-all').set('Authorization', 'Bearer x').expect(200);

    expect(res.body).toEqual({ data: { sessionsRevoked: 2 } });
    expect(auth.logoutAll).toHaveBeenCalledWith('u1');
  });
});
