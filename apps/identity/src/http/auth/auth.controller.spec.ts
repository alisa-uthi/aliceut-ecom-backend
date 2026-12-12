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
import { OAuthService } from './oauth.service';
import { PasswordRecoveryService } from './password-recovery.service';
import { RegistrationService } from './registration.service';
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
  const auth = { login: jest.fn(), refresh: jest.fn(), logout: jest.fn(), logoutAll: jest.fn(), exchangeOauthCode: jest.fn() };
  const registration = { register: jest.fn(), verifyEmail: jest.fn(), resendVerification: jest.fn() };
  const recovery = { forgotPassword: jest.fn(), resetPassword: jest.fn(), changePassword: jest.fn() };
  const oauth = { begin: jest.fn(), complete: jest.fn(), callbackPath: jest.fn((p: string) => `/api/v1/auth/${p.toLowerCase()}/callback`) };
  const http = (): App => app.getHttpServer() as App;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ SERVICE_NAME: 't', LOG_LEVEL: 'fatal' })] }), AppLoggerModule.forRoot(), FakeRateLimitModule],
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: auth },
        { provide: RegistrationService, useValue: registration },
        { provide: OAuthService, useValue: oauth },
        { provide: PasswordRecoveryService, useValue: recovery },
        { provide: IDENTITY_OPTIONS, useValue: { accessTtlSeconds: 900, refreshTtlSeconds: 604800, allowedOrigins: ['http://localhost:4200'], secureCookies: true } },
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

  describe('register, verify-email, resend-verification', () => {
    const body = { email: 'New@Example.com', password: 'Passw0rdOK', fullName: 'New Buyer', accountType: 'B2C' };
    const registered = { body: { ...SESSION.body, user: { ...SESSION.body.user, emailVerified: false } }, refreshToken: 'r'.repeat(64) };

    it('should answer 201 with the session top-level and the refresh token only in the cookie', async () => {
      registration.register.mockResolvedValue(registered);

      const res = await request(http()).post('/api/v1/auth/register').set('User-Agent', 'jest-agent').send(body).expect(201);

      expect(res.body).toEqual(registered.body);
      expect(JSON.stringify(res.body)).not.toContain(registered.refreshToken);
      expect((res.headers['set-cookie'] as unknown as string[])[0]).toMatch(/^refreshToken=r+;.*HttpOnly.*SameSite=Strict/i);
      expect(res.headers['cache-control']).toBeUndefined();
      expect(registration.register).toHaveBeenCalledWith(body, expect.objectContaining({ userAgent: 'jest-agent' }));
    });

    it.each([
      ['a short password', { password: 'abc1' }],
      ['a password without a digit', { password: 'abcdefgh' }],
      ['a password without a letter', { password: '12345678' }],
      ['a password over 128 characters', { password: `a1${'x'.repeat(127)}` }],
      ['a bad email', { email: 'nope' }],
      ['an empty full name', { fullName: '   ' }],
      ['an unknown account type', { accountType: 'ADMIN' }],
      ['an extra field (roles)', { roles: ['ADMIN'] }],
    ])('should answer 400 for %s and never call the service', async (_label, over) => {
      const res = await request(http()).post('/api/v1/auth/register').send({ ...body, ...over }).expect(400);

      expect(registration.register).not.toHaveBeenCalled();
      expect(JSON.stringify(res.body)).not.toContain('Passw0rdOK');
    });

    it('should accept the boundary passwords of 8 and 128 characters', async () => {
      registration.register.mockResolvedValue(registered);

      await request(http()).post('/api/v1/auth/register').send({ ...body, password: 'abcdefg1' }).expect(201);
      await request(http()).post('/api/v1/auth/register').send({ ...body, password: `a1${'x'.repeat(126)}` }).expect(201);
    });

    it('should answer 200 { data: { message } } for verify-email and 400 without a token', async () => {
      registration.verifyEmail.mockResolvedValue(undefined);

      const res = await request(http()).post('/api/v1/auth/verify-email').send({ token: 'a'.repeat(64) }).expect(200);
      await request(http()).post('/api/v1/auth/verify-email').send({}).expect(400);

      expect(res.body).toEqual({ data: { message: 'Email verified' } });
    });

    it('should keep resend-verification behind the access token and answer 202 for the caller', async () => {
      registration.resendVerification.mockResolvedValue(undefined);

      await request(http()).post('/api/v1/auth/resend-verification').expect(401);
      const res = await request(http()).post('/api/v1/auth/resend-verification').set('Authorization', 'Bearer x').expect(202);

      expect(res.body).toEqual({ data: { message: 'Verification email queued' } });
      expect(registration.resendVerification).toHaveBeenCalledWith('u1');
    });
  });

  describe('OAuth routes', () => {
    it('should 302 to the location the service chose, set the signed __Secure- state cookie scoped to the callback, and forbid caching and referrers', async () => {
      oauth.begin.mockResolvedValue({
        location: 'https://accounts.example/consent?state=abc',
        setStateCookie: { name: '__Secure-oauth_state_google', value: 'v', maxAgeSeconds: 300, path: '/api/v1/auth/google/callback' },
      });

      const res = await request(http()).get('/api/v1/auth/google?code_challenge=x').expect(302);

      expect(res.headers['location']).toBe('https://accounts.example/consent?state=abc');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!;
      expect(cookie).toMatch(/^__Secure-oauth_state_google=v;/);
      expect(cookie).toMatch(/HttpOnly/);
      expect(cookie).toMatch(/Secure/);
      expect(cookie).toMatch(/SameSite=Lax/);
      expect(cookie).toMatch(/Path=\/api\/v1\/auth\/google\/callback/);
      expect(cookie).toMatch(/Max-Age=300/);
    });

    it.each(['google', 'facebook'])('should pass the state cookie of the %s callback to the service, clear it and redirect with no-store and no-referrer', async (provider) => {
      oauth.complete.mockResolvedValue({ location: 'http://localhost:4200/auth/callback?code=x' });

      const res = await request(http()).get(`/api/v1/auth/${provider}/callback?code=c&state=s`).set('Cookie', `__Secure-oauth_state_${provider}=signed`).expect(302);

      expect(res.headers['location']).toBe('http://localhost:4200/auth/callback?code=x');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(oauth.complete).toHaveBeenCalledWith(provider.toUpperCase(), expect.anything(), 'signed');
      expect((res.headers['set-cookie'] as unknown as string[])[0]).toMatch(new RegExp(`^__Secure-oauth_state_${provider}=;.*Path=/api/v1/auth/${provider}/callback`));
    });

    it('should use the plain cookie name and drop Secure only when the deployment says so (development and test)', async () => {
      const dev = await Test.createTestingModule({
        imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ SERVICE_NAME: 't', LOG_LEVEL: 'fatal' })] }), AppLoggerModule.forRoot(), FakeRateLimitModule],
        controllers: [AuthController],
        providers: [
          { provide: AuthService, useValue: auth },
          { provide: RegistrationService, useValue: registration },
          { provide: OAuthService, useValue: oauth },
          { provide: PasswordRecoveryService, useValue: recovery },
          { provide: IDENTITY_OPTIONS, useValue: { allowedOrigins: [], secureCookies: false } },
          CookieOriginGuard,
          { provide: APP_GUARD, useValue: fakeGuard },
        ],
      }).compile();
      const devApp = dev.createNestApplication();
      configureApp(devApp, configureObservability(devApp));
      await devApp.init();
      oauth.complete.mockResolvedValue({ location: 'http://localhost:4200/auth/callback?code=x' });

      const res = await request(devApp.getHttpServer() as App).get('/api/v1/auth/google/callback?code=c&state=s').set('Cookie', 'oauth_state_google=signed').expect(302);

      expect(oauth.complete).toHaveBeenLastCalledWith('GOOGLE', expect.anything(), 'signed');
      expect((res.headers['set-cookie'] as unknown as string[])[0]).not.toMatch(/Secure/);
      await devApp.close();
    });

    it('should exchange a code with a verifier: session top-level, refresh cookie, no-store, no-referrer; 403 for a foreign Origin; 400 without a verifier', async () => {
      auth.exchangeOauthCode.mockResolvedValue(SESSION);
      const body = { code: 'c'.repeat(64), codeVerifier: 'v'.repeat(50) };

      const ok = await request(http()).post('/api/v1/auth/oauth/exchange').send(body).expect(200);
      await request(http()).post('/api/v1/auth/oauth/exchange').set('Origin', 'https://evil.example').send(body).expect(403);
      await request(http()).post('/api/v1/auth/oauth/exchange').send({ code: body.code }).expect(400);
      await request(http()).post('/api/v1/auth/oauth/exchange').send({ ...body, codeVerifier: 'short' }).expect(400);
      await request(http()).post('/api/v1/auth/oauth/exchange').send({}).expect(400);

      expect(ok.body).toEqual(SESSION.body);
      expect(ok.headers['referrer-policy']).toBe('no-referrer');
      expect((ok.headers['set-cookie'] as unknown as string[])[0]).toContain(`refreshToken=${SESSION.refreshToken}`);
      expect(auth.exchangeOauthCode).toHaveBeenCalledTimes(1);
      expect(auth.exchangeOauthCode).toHaveBeenCalledWith(body.code, body.codeVerifier, expect.anything());
    });
  });
  describe('password recovery', () => {
    const TOKEN = 'a'.repeat(64);

    it('should answer 202 with the fixed message and pass only the dto', async () => {
      recovery.forgotPassword.mockResolvedValue(undefined);

      const res = await request(http()).post('/api/v1/auth/forgot-password').send({ email: ' Ada@Example.com ', portal: 'SELLER' }).expect(202);

      expect(res.body).toEqual({ data: { message: 'If the email exists, a reset link has been sent' } });
      expect(recovery.forgotPassword).toHaveBeenCalledWith({ email: 'Ada@Example.com', portal: 'SELLER' });
    });

    it.each([{ email: 'a@b.co', portal: 'ADMIN' }, { email: 'a@b.co', portal: 'nope' }, { email: 'a@b.co' }, { email: 'not-an-email', portal: 'BUYER' }, { portal: 'BUYER' }])('should answer 400 for the forgot body %j without reaching the service', async (body) => {
      await request(http()).post('/api/v1/auth/forgot-password').send(body).expect(400);
      expect(recovery.forgotPassword).not.toHaveBeenCalled();
    });

    it('should reset with 200 and the fixed message, sending no cookie and no session', async () => {
      recovery.resetPassword.mockResolvedValue(undefined);

      const res = await request(http()).post('/api/v1/auth/reset-password').send({ token: TOKEN, newPassword: 'NewPassw0rd', portal: 'BUYER' }).expect(200);

      expect(res.body).toEqual({ data: { message: 'Password updated. All sessions revoked.' } });
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(recovery.resetPassword).toHaveBeenCalledWith({ token: TOKEN, newPassword: 'NewPassw0rd', portal: 'BUYER' });
    });

    it.each([
      { token: TOKEN, newPassword: 'short1', portal: 'BUYER' },
      { token: TOKEN, newPassword: 'onlyletters', portal: 'BUYER' },
      { token: TOKEN, newPassword: '12345678', portal: 'BUYER' },
      { token: TOKEN, newPassword: `a1${'x'.repeat(127)}`, portal: 'BUYER' },
      { token: TOKEN, newPassword: 'NewPassw0rd', portal: 'ADMIN' },
      { newPassword: 'NewPassw0rd', portal: 'BUYER' },
      { token: '', newPassword: 'NewPassw0rd', portal: 'BUYER' },
    ])('should answer 400 for the reset body %j and never echo the password', async (body) => {
      const res = await request(http()).post('/api/v1/auth/reset-password').send(body).expect(400);

      expect(JSON.stringify(res.body)).not.toContain('NewPassw0rd');
      expect(recovery.resetPassword).not.toHaveBeenCalled();
    });

    it('should change the password for the JWT user, handing the refresh cookie to the service', async () => {
      recovery.changePassword.mockResolvedValue(undefined);

      const res = await request(http()).patch('/api/v1/auth/change-password').set('Authorization', 'Bearer x').set('Cookie', COOKIE).send({ currentPassword: 'OldPassw0rd', newPassword: 'NewPassw0rd' }).expect(200);

      expect(res.body).toEqual({ data: { message: 'Password changed. All other sessions revoked.' } });
      expect(recovery.changePassword).toHaveBeenCalledWith('u1', { currentPassword: 'OldPassw0rd', newPassword: 'NewPassw0rd' }, 'c'.repeat(64));
    });

    it('should require a JWT, refuse a foreign Origin with 403, and validate the new password before the service', async () => {
      const body = { currentPassword: 'OldPassw0rd', newPassword: 'NewPassw0rd' };

      await request(http()).patch('/api/v1/auth/change-password').send(body).expect(401);
      await request(http()).patch('/api/v1/auth/change-password').set('Authorization', 'Bearer x').set('Origin', 'https://evil.example').set('Cookie', COOKIE).send(body).expect(403);
      await request(http()).patch('/api/v1/auth/change-password').set('Authorization', 'Bearer x').set('Cookie', COOKIE).send({ currentPassword: 'OldPassw0rd', newPassword: 'weak' }).expect(400);
      await request(http()).patch('/api/v1/auth/change-password').set('Authorization', 'Bearer x').set('Cookie', COOKIE).send({ newPassword: 'NewPassw0rd' }).expect(400);
      expect(recovery.changePassword).not.toHaveBeenCalled();
    });

    it('should pass an absent cookie through as undefined so the service answers 401', async () => {
      recovery.changePassword.mockRejectedValue(new UnauthorizedError('Session cookie missing — sign in again'));

      await request(http()).patch('/api/v1/auth/change-password').set('Authorization', 'Bearer x').send({ currentPassword: 'OldPassw0rd', newPassword: 'NewPassw0rd' }).expect(401);

      expect(recovery.changePassword).toHaveBeenCalledWith('u1', expect.anything(), undefined);
    });
  });
});
