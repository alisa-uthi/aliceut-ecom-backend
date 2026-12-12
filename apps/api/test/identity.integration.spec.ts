import { Global, Module, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type Redis from 'ioredis';
import { decodeJwt, SignJWT } from 'jose';
import request from 'supertest';
import type { App } from 'supertest/types';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { DataSource } from 'typeorm';

import { IdentityHttpModule } from '@identity/http';
import { SELLER_CLAIMS_READER } from '@lib/contracts';
import { MetricsRegistry } from '@lib/platform';
import { REDIS_CLIENT, TokenRevocationModule } from '@lib/platform/redis';
import { AppLoggerModule, configureApp, configureObservability, JwtAuthGuard, TOKEN_REVOKER } from '@lib/shared';

import { fakeObjectStorageModule } from './support/in-memory-object-storage';
import { startTestDatabase, type TestDatabase } from '../../../tools/test-db';
import { InterimReadersModule } from '../src/interim/interim-readers.module';

jest.setTimeout(300_000);

const JWT_SECRET = 'identity-it-secret-'.padEnd(48, '0');
const DEMO = {
  consumer: { email: 'consumer@aliceut.dev', password: 'Consumer1234!', roles: ['BUYER'], accountType: 'B2C' },
  seller: { email: 'seller@aliceut.dev', password: 'Seller1234!', roles: ['SELLER'], accountType: 'B2C' },
  admin: { email: 'admin@aliceut.dev', password: 'Admin1234!', roles: ['ADMIN'], accountType: 'B2C' },
} as const;

function globalDataSourceModule(dataSource: DataSource): new () => object {
  @Global()
  @Module({ providers: [{ provide: DataSource, useValue: dataSource }], exports: [DataSource] })
  class TestDatabaseModule {}
  return TestDatabaseModule;
}

/** The refresh cookie value out of a response, or undefined when the response did not set one. */
function refreshCookie(res: request.Response): string | undefined {
  const raw = (res.headers['set-cookie'] as unknown as string[] | undefined)?.find((c) => c.startsWith('refreshToken='));
  const value = raw?.split(';')[0]?.slice('refreshToken='.length);
  return value === undefined || value === '' ? undefined : value;
}

const rawCookie = (res: request.Response): string => (res.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('refreshToken='))!;

/**
 * Identity wired as apps/api wires it: the real global JwtAuthGuard, the real Redis revocation store and rate limiter
 * (a real redis:7 container, not a fake), the real IdentityHttpModule and the interim seller reader, over real Postgres
 * with the real migrations. The demo accounts are inserted with the same row shape and the same `argon2` call
 * (argon2id, m=65536 t=3 p=4) as tools/dev/seed; the seed itself is dev tooling and is not imported into other tests.
 */
describe('identity: login and session management (real Postgres, real Redis)', () => {
  let db: TestDatabase;
  let dataSource: DataSource;
  let redisContainer: StartedTestContainer;
  let app: INestApplication;
  const http = (): App => app.getHttpServer() as App;
  const NOW_SQL = "'2026-01-01T00:00:00Z'";

  async function insertUser(email: string, password: string | null, over: { roles?: string[]; status?: string; verified?: boolean; accountType?: string } = {}): Promise<string> {
    const argon2 = await import('argon2');
    const hash = password === null ? null : await argon2.hash(password, { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 4 });
    const rows = await dataSource.query<Array<{ id: string }>>(
      `INSERT INTO identity."user" (email, full_name, roles, email_verified, account_type, password_hash, status, created_at, updated_at)
       VALUES ($1, 'Demo', $2::text[], $3, $4, $5, $6, ${NOW_SQL}, ${NOW_SQL}) RETURNING id`,
      [email, over.roles ?? ['BUYER'], over.verified ?? true, over.accountType ?? 'B2C', hash, over.status ?? 'ACTIVE'],
    );
    return rows[0]!.id;
  }

  beforeAll(async () => {
    db = await startTestDatabase();
    dataSource = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
    redisContainer = await new GenericContainer('redis:7-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start();

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              SERVICE_NAME: 'aliceut-api-test',
              LOG_LEVEL: 'fatal',
              JWT_SECRET,
              JWT_ACCESS_TTL_SECONDS: 900,
              JWT_REFRESH_TTL_SECONDS: 604800,
              REDIS_URL: `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`,
              ALLOWED_ORIGINS: 'http://localhost:4200',
            }),
          ],
        }),
        AppLoggerModule.forRoot(),
        globalDataSourceModule(dataSource),
        TokenRevocationModule,
        IdentityHttpModule.register({ providers: [InterimReadersModule, fakeObjectStorageModule()] }),
      ],
      providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }],
    }).compile();
    app = moduleRef.createNestApplication();
    // One trusted proxy hop, like the compose deployment behind a load balancer: X-Forwarded-For carries the client.
    configureApp(app, configureObservability(app), { trustProxy: 1 });
    await app.init();

    await insertUser(DEMO.consumer.email, DEMO.consumer.password);
    const sellerUser = await insertUser(DEMO.seller.email, DEMO.seller.password, { roles: ['SELLER'] });
    await dataSource.query(
      `INSERT INTO seller.seller_profile (user_id, business_name, tax_id, address_line_1, city, postal_code, country_code, kyc_status, suspension_status, created_at, updated_at)
       VALUES ($1, 'Demo Store', 'T', '1 St', 'BKK', '10110', 'TH', 'APPROVED', 'ACTIVE', ${NOW_SQL}, ${NOW_SQL})`,
      [sellerUser],
    );
    await insertUser(DEMO.admin.email, DEMO.admin.password, { roles: ['ADMIN'] });
  });

  beforeEach(async () => {
    // Fresh rate-limit budgets and no revocation keys per test: every request comes from the same loopback address.
    await app.get<Redis>(REDIS_CLIENT, { strict: false }).flushall();
  });

  afterAll(async () => {
    await app.close();
    await dataSource.destroy();
    await redisContainer.stop();
    await db.stop();
  });

  const login = (email: string, password: string, portal: string, ip?: string): request.Test => {
    const req = request(http()).post('/api/v1/auth/login').send({ email, password, portal });
    return ip === undefined ? req : req.set('X-Forwarded-For', ip);
  };
  const sessionRows = async (email: string): Promise<Array<{ revoked_at: Date | null; replaced_by_id: string | null; token_hash: string }>> =>
    dataSource.query(
      `SELECT s.revoked_at, s.replaced_by_id, s.token_hash FROM identity.refresh_session s JOIN identity."user" u ON u.id = s.user_id WHERE u.email = $1 ORDER BY s.created_at, s.id`,
      [email],
    );

  describe('POST /auth/login', () => {
    it('should log in a seeded demo buyer: top-level body, JWT claims, and the refresh token only as a hashed cookie', async () => {
      const res = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);

      expect(Object.keys(res.body as object).sort()).toEqual(['accessToken', 'user']);
      expect(res.body.user).toEqual({ id: expect.any(String), email: DEMO.consumer.email, fullName: 'Demo', roles: ['BUYER'], emailVerified: true, accountType: 'B2C' });
      const claims = decodeJwt(res.body.accessToken as string);
      expect(claims).toMatchObject({ sub: res.body.user.id, roles: ['BUYER'], email_verified: true, account_type: 'B2C', seller_kyc_status: null, seller_suspension_status: null });
      expect(claims.exp! - claims.iat!).toBe(900);

      const cookie = rawCookie(res);
      expect(cookie).toMatch(/^refreshToken=[0-9a-f]{64};/);
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('SameSite=Strict');
      expect(cookie).toContain('Path=/api/v1/auth');
      expect(cookie).toContain('Max-Age=604800');
      expect(JSON.stringify(res.body)).not.toContain(refreshCookie(res)!);

      const rows = await sessionRows(DEMO.consumer.email);
      expect(rows.some((r) => r.token_hash === refreshCookie(res))).toBe(false);
      expect(rows.some((r) => /^[0-9a-f]{64}$/.test(r.token_hash))).toBe(true);
    });

    it('should log in the seeded seller with its KYC and suspension standing in the token, and the seeded admin at the admin portal', async () => {
      const seller = await login(DEMO.seller.email, DEMO.seller.password, 'SELLER').expect(200);
      const admin = await login(DEMO.admin.email, DEMO.admin.password, 'ADMIN').expect(200);

      expect(decodeJwt(seller.body.accessToken as string)).toMatchObject({ roles: ['SELLER'], account_type: null, seller_kyc_status: 'APPROVED', seller_suspension_status: 'ACTIVE' });
      expect(decodeJwt(admin.body.accessToken as string)).toMatchObject({ roles: ['ADMIN'], account_type: null, seller_kyc_status: null });
    });

    it('should log in an email case-insensitively', async () => {
      await login('Consumer@ALICEUT.dev', DEMO.consumer.password, 'BUYER').expect(200);
    });

    it('should answer the same 401 body for an unknown email and for a wrong password', async () => {
      const unknown = await login('nobody@aliceut.dev', 'Whatever123!', 'BUYER').expect(401);
      const wrong = await login(DEMO.consumer.email, 'Wrong-password-1', 'BUYER').expect(401);

      expect(unknown.body).toEqual({ statusCode: 401, error: 'UNAUTHORIZED', message: 'Invalid credentials' });
      expect(wrong.body).toEqual(unknown.body);
      expect(refreshCookie(unknown)).toBeUndefined();
      expect(refreshCookie(wrong)).toBeUndefined();
    });

    it('should answer 401 for an OAuth-only account (no password hash) whatever password is sent', async () => {
      await insertUser('oauth@aliceut.dev', null);

      const res = await login('oauth@aliceut.dev', 'AnyPassword1', 'BUYER').expect(401);

      expect(res.body.message).toBe('Invalid credentials');
    });

    it('should answer 403 PORTAL_MISMATCH, not 401, for a correct password at a portal whose role is not held', async () => {
      const res = await login(DEMO.consumer.email, DEMO.consumer.password, 'SELLER').expect(403);

      expect(res.body).toEqual({ statusCode: 403, error: 'PORTAL_MISMATCH', message: 'This account cannot sign in from this portal.' });
      await login(DEMO.consumer.email, DEMO.consumer.password, 'ADMIN').expect(403);
      await login(DEMO.admin.email, DEMO.admin.password, 'BUYER').expect(403);
      await login(DEMO.seller.email, DEMO.seller.password, 'BUYER').expect(403);
    });

    it('should not leak the portal mismatch to a wrong password: it stays 401', async () => {
      await login(DEMO.consumer.email, 'Wrong-password-1', 'ADMIN').expect(401);
    });

    it('should let a BUYER+SELLER account sign in at either portal, with both roles in the token', async () => {
      await insertUser('both@aliceut.dev', 'Both-account-1', { roles: ['BUYER', 'SELLER'] });

      const buyer = await login('both@aliceut.dev', 'Both-account-1', 'BUYER').expect(200);
      const seller = await login('both@aliceut.dev', 'Both-account-1', 'SELLER').expect(200);

      expect(decodeJwt(buyer.body.accessToken as string).roles).toEqual(['BUYER', 'SELLER']);
      expect(decodeJwt(seller.body.accessToken as string).roles).toEqual(['BUYER', 'SELLER']);
    });

    it.each(['SUSPENDED', 'BANNED'])('should answer 403 ACCOUNT_SUSPENDED for a %s account with the right password', async (status) => {
      await insertUser(`${status.toLowerCase()}@aliceut.dev`, 'Suspended-1', { status });

      const res = await login(`${status.toLowerCase()}@aliceut.dev`, 'Suspended-1', 'BUYER').expect(403);

      expect(res.body).toEqual({ statusCode: 403, error: 'ACCOUNT_SUSPENDED', message: 'Account suspended' });
      expect(await sessionRows(`${status.toLowerCase()}@aliceut.dev`)).toEqual([]);
    });

    it('should let an unverified account sign in with email_verified false in the token', async () => {
      await insertUser('unverified@aliceut.dev', 'Unverified-1', { verified: false });

      const res = await login('unverified@aliceut.dev', 'Unverified-1', 'BUYER').expect(200);

      expect(res.body.user.emailVerified).toBe(false);
      expect(decodeJwt(res.body.accessToken as string).email_verified).toBe(false);
    });

    it('should answer 400 with errors[] for a bad body, without echoing the password', async () => {
      const res = await request(http()).post('/api/v1/auth/login').send({ email: 'not-an-email', password: 'SuperSecret-Do-Not-Echo', portal: 'CUSTOMER', extra: 1 }).expect(400);

      expect(res.body.error).toBe('BAD_REQUEST');
      expect(res.body.errors.map((e: { field: string }) => e.field).sort()).toEqual(['email', 'extra', 'portal']);
      expect(JSON.stringify(res.body)).not.toContain('SuperSecret-Do-Not-Echo');
    });

    it('should answer 429 with Retry-After on the 11th attempt from one IP, while a second IP keeps its own budget', async () => {
      const ipA = '198.51.100.10';
      const ipB = '198.51.100.11';
      for (let i = 0; i < 10; i += 1) {
        // A different account every time, so the per-account counter does not trip: this isolates the per-IP counter.
        const res = await login(`nobody-${String(i)}@aliceut.dev`, 'Whatever123!', 'BUYER', ipA).expect(401);
        expect(res.headers['x-ratelimit-limit']).toBe('10');
        expect(res.headers['x-ratelimit-remaining']).toBe(String(9 - i));
      }

      const limited = await login('nobody-x@aliceut.dev', 'Whatever123!', 'BUYER', ipA).expect(429);

      expect(limited.body).toEqual({ statusCode: 429, error: 'TOO_MANY_REQUESTS', message: 'Too many requests. Try again later.' });
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect(Number(limited.headers['retry-after'])).toBeLessThanOrEqual(900);
      // The throttled IP is refused even with the right credentials; another source IP is untouched.
      await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER', ipA).expect(429);
      await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER', ipB).expect(200);
    });

    it('should throttle per ACCOUNT across many IPs, with the same generic 429, for a known and for an unknown email', async () => {
      for (const email of [DEMO.consumer.email, 'ghost@aliceut.dev']) {
        for (let i = 0; i < 10; i += 1) {
          await login(email, 'Wrong-password-1', 'BUYER', `203.0.113.${String(i + 1)}`).expect(401);
        }
        const limited = await login(email, 'Wrong-password-1', 'BUYER', '203.0.113.200').expect(429);
        expect(limited.body).toEqual({ statusCode: 429, error: 'TOO_MANY_REQUESTS', message: 'Too many requests. Try again later.' });
        expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      }
    });

    it('should keep the email out of every Redis key it writes', async () => {
      await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER', '203.0.113.50').expect(200);

      const keys = await app.get<Redis>(REDIS_CLIENT, { strict: false }).keys('*');

      expect(keys.length).toBeGreaterThan(0);
      expect(keys.filter((k) => /consumer|aliceut/i.test(k))).toEqual([]);
      expect(keys.some((k) => /^rl:auth-login:acct:[0-9a-f]{64}$/.test(k))).toBe(true);
    });

    it('should ignore a spoofed X-Forwarded-For prefix: with one trusted hop the right-most entry is the client', async () => {
      for (let i = 0; i < 10; i += 1) {
        await login(`spoof-${String(i)}@aliceut.dev`, 'Whatever123!', 'BUYER', `10.9.9.${String(i)}, 198.51.100.77`).expect(401);
      }

      // Ten different forged left-most addresses, one real client (198.51.100.77): still one budget.
      await login('spoof-x@aliceut.dev', 'Whatever123!', 'BUYER', '10.9.9.99, 198.51.100.77').expect(429);
    });
  });

  describe('POST /auth/refresh', () => {
    async function freshSession(): Promise<{ accessToken: string; cookie: string }> {
      const res = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);
      return { accessToken: res.body.accessToken as string, cookie: refreshCookie(res)! };
    }
    const refresh = (cookie?: string): request.Test => {
      const req = request(http()).post('/api/v1/auth/refresh');
      return cookie === undefined ? req : req.set('Cookie', `refreshToken=${cookie}`);
    };

    it('should rotate: a new pair is issued and the used token is revoked and linked to its replacement', async () => {
      const first = await freshSession();

      const res = await refresh(first.cookie).expect(200);

      expect(Object.keys(res.body as object).sort()).toEqual(['accessToken', 'user']);
      const next = refreshCookie(res)!;
      expect(next).toMatch(/^[0-9a-f]{64}$/);
      expect(next).not.toBe(first.cookie);
      expect(rawCookie(res)).toContain('Path=/api/v1/auth');
      const rows = (await sessionRows(DEMO.consumer.email)).slice(-2);
      expect(rows[0]!.revoked_at).not.toBeNull();
      expect(rows[0]!.replaced_by_id).not.toBeNull();
      expect(rows[1]!.revoked_at).toBeNull();
      // The rotated-in token works once more.
      await refresh(next).expect(200);
    });

    it('should treat replay of a rotated token as theft: 401, the whole family revoked, in-flight access tokens dead', async () => {
      const first = await freshSession();
      const second = await refresh(first.cookie).expect(200);
      const legitRefresh = refreshCookie(second)!;
      const legitAccess = second.body.accessToken as string;

      // The attacker replays the token that was already rotated.
      const replay = await refresh(first.cookie).expect(401);

      expect(replay.body).toEqual({ statusCode: 401, error: 'UNAUTHORIZED', message: 'Invalid refresh token' });
      expect(rawCookie(replay)).toContain('Expires=Thu, 01 Jan 1970');
      // The legitimate holder's newest refresh token is dead too: every session of the family is revoked.
      await refresh(legitRefresh).expect(401);
      expect((await sessionRows(DEMO.consumer.email)).filter((r) => r.revoked_at === null)).toEqual([]);
      // The access token the legitimate user already held no longer passes the guard, with the generic message.
      const probe = await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${legitAccess}`).expect(401);
      expect(probe.body.message).toBe('Invalid or expired token.');
      // Only the holder of the password gets back in, IMMEDIATELY (same second as the bump), and the new token passes.
      const back = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);
      await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${back.body.accessToken as string}`).expect(200);
    });

    it('should reject a thief access token minted in the SAME second as the revocation bump, and accept the re-login stamped after it', async () => {
      const first = await freshSession();
      const redis = app.get<Redis>(REDIS_CLIENT, { strict: false });
      // The thief rotates first and walks away with a fresh access token; then the legitimate holder replays the old token.
      const thief = await refresh(first.cookie).expect(200);
      const thiefAccess = thief.body.accessToken as string;

      await refresh(first.cookie).expect(401);

      const revokeBefore = Number(await redis.get(`auth:revoke_before:${thief.body.user.id as string}`));
      const thiefIat = decodeJwt(thiefAccess).iat!;
      // No sleeping: the bump landed in the second the thief token was issued in, or a later one, never before it.
      expect(revokeBefore).toBeGreaterThanOrEqual(thiefIat);
      await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${thiefAccess}`).expect(401);
      // The legitimate re-login in that same second is stamped revoke_before + 1 and passes.
      const back = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);
      expect(decodeJwt(back.body.accessToken as string).iat).toBeGreaterThan(revokeBefore);
      await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${back.body.accessToken as string}`).expect(200);
    });

    it('should answer 401 for no cookie, a malformed cookie and an unknown token', async () => {
      await refresh().expect(401);
      await refresh('not-a-token').expect(401);
      await refresh('a'.repeat(64)).expect(401);
    });

    it('should answer 401 "Token expired" for an expired session and leave the family alone', async () => {
      const first = await freshSession();
      await dataSource.query(`UPDATE identity.refresh_session SET expires_at = now() - interval '1 second' WHERE revoked_at IS NULL AND user_id = (SELECT id FROM identity."user" WHERE email = $1)`, [DEMO.consumer.email]);

      const res = await refresh(first.cookie).expect(401);

      expect(res.body.message).toBe('Token expired');
    });

    it('should treat replay of an EXPIRED revoked token as theft as well', async () => {
      const first = await freshSession();
      const second = await refresh(first.cookie).expect(200);
      await dataSource.query(`UPDATE identity.refresh_session SET expires_at = now() - interval '1 day'`);

      await refresh(first.cookie).expect(401);

      await refresh(refreshCookie(second)).expect(401);
    });

    it('should re-read the seller standing so a status change lands in the new access token', async () => {
      const res = await login(DEMO.seller.email, DEMO.seller.password, 'SELLER').expect(200);
      await dataSource.query(`UPDATE seller.seller_profile SET suspension_status = 'SUSPENDED' WHERE business_name = 'Demo Store'`);

      const rotated = await refresh(refreshCookie(res)).expect(200);

      expect(decodeJwt(rotated.body.accessToken as string)).toMatchObject({ seller_kyc_status: 'APPROVED', seller_suspension_status: 'SUSPENDED' });
      await dataSource.query(`UPDATE seller.seller_profile SET suspension_status = 'ACTIVE' WHERE business_name = 'Demo Store'`);
    });

    it('should refuse to refresh once the account is suspended, and revoke its sessions', async () => {
      await insertUser('later-suspended@aliceut.dev', 'Later-Susp-1');
      const res = await login('later-suspended@aliceut.dev', 'Later-Susp-1', 'BUYER').expect(200);
      await dataSource.query(`UPDATE identity."user" SET status = 'SUSPENDED' WHERE email = 'later-suspended@aliceut.dev'`);

      await refresh(refreshCookie(res)).expect(401);

      expect((await sessionRows('later-suspended@aliceut.dev')).every((r) => r.revoked_at !== null)).toBe(true);
    });

    it('should serialise two concurrent presentations of one token: exactly one rotation wins', async () => {
      const first = await freshSession();

      const results = await Promise.all([refresh(first.cookie), refresh(first.cookie)]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    });
  });

  describe('POST /auth/logout', () => {
    const logout = (cookie?: string, origin?: string): request.Test => {
      let req = request(http()).post('/api/v1/auth/logout');
      if (cookie !== undefined) req = req.set('Cookie', `refreshToken=${cookie}`);
      if (origin !== undefined) req = req.set('Origin', origin);
      return req;
    };

    it('should revoke only the calling session, clear the cookie and answer 204, authenticated by the cookie alone', async () => {
      const a = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);
      const b = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);
      const before = await sessionRows(DEMO.consumer.email);

      const res = await logout(refreshCookie(a)).expect(204);

      expect(rawCookie(res)).toMatch(/^refreshToken=;/);
      expect(rawCookie(res)).toContain('Path=/api/v1/auth');
      const after = await sessionRows(DEMO.consumer.email);
      const changed = after.filter((row, i) => (row.revoked_at === null) !== (before[i]!.revoked_at === null));
      // Exactly one row changed (a's), b's row is still active and still rotates.
      expect(changed).toHaveLength(1);
      expect(after.filter((r) => r.revoked_at === null).length).toBe(before.filter((r) => r.revoked_at === null).length - 1);
      await request(http()).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(b)!}`).expect(200);
    });

    it('should work with an EXPIRED access token, since the access token is never read', async () => {
      const a = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);
      const now = Math.floor(Date.now() / 1000);
      const expired = await new SignJWT({ sub: 'x', roles: ['BUYER'] }).setProtectedHeader({ alg: 'HS256' }).setIssuer('aliceut-ecom-api').setAudience('aliceut-ecom').setIssuedAt(now - 4000).setExpirationTime(now - 3000).sign(new TextEncoder().encode(JWT_SECRET));

      await logout(refreshCookie(a)).set('Authorization', `Bearer ${expired}`).expect(204);

      // The one session this test created is revoked; the access token's expiry never mattered.
      await request(http()).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(a)!}`).expect(401);
    });

    it('should not bump auth:revoke_before: logging out one device leaves the access tokens of the others valid', async () => {
      const a = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);
      const b = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);

      await logout(refreshCookie(a)).expect(204);

      expect(await app.get<Redis>(REDIS_CLIENT, { strict: false }).get(`auth:revoke_before:${a.body.user.id as string}`)).toBeNull();
      await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${b.body.accessToken as string}`).expect(200);
    });

    it('should be idempotent: 204 with no cookie, with a revoked cookie, with garbage and with an unknown token', async () => {
      const a = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);

      await logout().expect(204);
      await logout(refreshCookie(a)).expect(204);
      await logout(refreshCookie(a)).expect(204);
      await logout('garbage').expect(204);
      await logout('a'.repeat(64)).expect(204);
    });

    it('should answer 403 for a foreign Origin without revoking, and 204 for an allowed or absent one', async () => {
      const a = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);

      await logout(refreshCookie(a), 'https://evil.example').expect(403);
      expect((await sessionRows(DEMO.consumer.email)).filter((r) => r.revoked_at === null)).toHaveLength(1);
      await logout(refreshCookie(a), 'http://localhost:4200').expect(204);
    });

    it('should leave another user\'s session untouched', async () => {
      const buyer = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);
      const admin = await login(DEMO.admin.email, DEMO.admin.password, 'ADMIN').expect(200);

      await logout(refreshCookie(buyer)).expect(204);

      await request(http()).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(admin)!}`).expect(200);
    });
  });

  describe('POST /auth/logout-all', () => {
    it('should revoke every session, bump auth:revoke_before, clear the cookie and report the count wrapped in data', async () => {
      const email = 'multi@aliceut.dev';
      await insertUser(email, 'Multi-session-1');
      const one = await login(email, 'Multi-session-1', 'BUYER').expect(200);
      const two = await login(email, 'Multi-session-1', 'BUYER').expect(200);
      await login(email, 'Multi-session-1', 'BUYER').expect(200);
      const userId = one.body.user.id as string;

      const res = await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${one.body.accessToken as string}`).expect(200);

      expect(res.body).toEqual({ data: { sessionsRevoked: 3 } });
      expect(rawCookie(res)).toMatch(/^refreshToken=;/);
      expect(Number(await app.get<Redis>(REDIS_CLIENT, { strict: false }).get(`auth:revoke_before:${userId}`))).toBeGreaterThan(0);
      await request(http()).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(two)!}`).expect(401);
      // The access token that authorised the call, and every other one issued before, is revoked at once.
      await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${one.body.accessToken as string}`).expect(401);
      // A fresh login in the same second works and a second logout-all then finds nothing left to revoke except that session.
      const again = await login(email, 'Multi-session-1', 'BUYER').expect(200);
      const second = await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${again.body.accessToken as string}`).expect(200);
      expect(second.body).toEqual({ data: { sessionsRevoked: 1 } });
    });

    it('should leave another user\'s sessions and access tokens untouched', async () => {
      const buyer = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);
      const admin = await login(DEMO.admin.email, DEMO.admin.password, 'ADMIN').expect(200);

      await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${buyer.body.accessToken as string}`).expect(200);

      await request(http()).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(admin)!}`).expect(200);
      await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${admin.body.accessToken as string}`).expect(200);
    });

    it('should answer 401 without a token', async () => {
      await request(http()).post('/api/v1/auth/logout-all').expect(401);
    });

    it('should never miss a session that a concurrent rotation is inserting (per-user advisory lock)', async () => {
      const email = 'race@aliceut.dev';
      await insertUser(email, 'Race-account-1');
      for (let round = 0; round < 6; round += 1) {
        const s = await login(email, 'Race-account-1', 'BUYER').expect(200);
        const bearer = `Bearer ${s.body.accessToken as string}`;

        // Rotation and logout-all fire together. Whichever order the lock gives them, no ACTIVE session may remain.
        await Promise.all([
          request(http()).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(s)!}`),
          request(http()).post('/api/v1/auth/logout-all').set('Authorization', bearer),
        ]);

        expect((await sessionRows(email)).filter((r) => r.revoked_at === null)).toEqual([]);
      }
    });
  });

  /** A second app over the same Postgres and Redis, for the failure scenarios that must not disturb the main app. */
  async function bootVariant(opts: {
    redisUrl?: string;
    dataSource?: DataSource;
    overrides?: Array<{ token: unknown; value: unknown }>;
    config?: Record<string, unknown>;
  } = {}): Promise<INestApplication> {
    let builder = Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              SERVICE_NAME: 'aliceut-api-test',
              LOG_LEVEL: 'fatal',
              JWT_SECRET,
              REDIS_URL: opts.redisUrl ?? `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`,
              ...opts.config,
            }),
          ],
        }),
        AppLoggerModule.forRoot(),
        globalDataSourceModule(opts.dataSource ?? dataSource),
        TokenRevocationModule,
        IdentityHttpModule.register({ providers: [InterimReadersModule, fakeObjectStorageModule()] }),
      ],
      providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }],
    });
    for (const o of opts.overrides ?? []) {
      builder = builder.overrideProvider(o.token as never).useValue(o.value);
    }
    const variant = (await builder.compile()).createNestApplication();
    configureApp(variant, configureObservability(variant), { trustProxy: 1 });
    await variant.init();
    return variant;
  }

  const bearerFor = async (sub: string, roles: string[] = ['BUYER']): Promise<string> => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ sub, roles, email_verified: true, account_type: 'B2C', seller_kyc_status: null, seller_suspension_status: null })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('aliceut-ecom-api')
      .setAudience('aliceut-ecom')
      .setIssuedAt(now)
      .setExpirationTime(now + 900)
      .sign(new TextEncoder().encode(JWT_SECRET));
  };

  describe('Redis down (a closed port): everything that depends on it fails closed', () => {
    let down: INestApplication;
    beforeAll(async () => {
      down = await bootVariant({ redisUrl: 'redis://127.0.0.1:1' });
    });
    afterAll(() => down.close());

    it('should answer 503 from the guard, not 200 and not 401, for an authenticated route', async () => {
      const res = await request(down.getHttpServer() as App).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${await bearerFor('11111111-1111-7111-8111-111111111111')}`);

      expect(res.status).toBe(503);
      expect(res.body.error).toBe('SERVICE_UNAVAILABLE');
    });

    it('should answer 503 from the login limiter before any password work, and create no session', async () => {
      const before = await sessionRows(DEMO.consumer.email);

      const res = await request(down.getHttpServer() as App).post('/api/v1/auth/login').send({ email: DEMO.consumer.email, password: DEMO.consumer.password, portal: 'BUYER' });

      expect(res.status).toBe(503);
      expect(await sessionRows(DEMO.consumer.email)).toHaveLength(before.length);
    });

    it('should keep a refresh cookie on a 503 (nothing was judged about the token) and not revoke or rotate the session', async () => {
      const s = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);
      const before = (await sessionRows(DEMO.consumer.email)).filter((r) => r.revoked_at === null).length;

      const res = await request(down.getHttpServer() as App).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(s)!}`);

      expect(res.status).toBe(503);
      expect(res.headers['set-cookie']).toBeUndefined();
      expect((await sessionRows(DEMO.consumer.email)).filter((r) => r.revoked_at === null).length).toBe(before);
      await request(http()).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(s)!}`).expect(200);
    });
  });

  describe('a failing revocation write after reuse detection', () => {
    it('should still answer 401, retry 3 times, count one failure on the metric and revoke the family in Postgres', async () => {
      const revokeBefore = jest.fn().mockRejectedValue(new Error('redis write failed'));
      const flaky = await bootVariant({ overrides: [{ token: TOKEN_REVOKER, value: { revokeBefore } }] });
      const s = await request(flaky.getHttpServer() as App).post('/api/v1/auth/login').send({ email: DEMO.consumer.email, password: DEMO.consumer.password, portal: 'BUYER' }).expect(200);
      const rotated = await request(flaky.getHttpServer() as App).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(s)!}`).expect(200);

      const replay = await request(flaky.getHttpServer() as App).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(s)!}`);

      expect(replay.status).toBe(401);
      expect(revokeBefore).toHaveBeenCalledTimes(3);
      expect((await sessionRows(DEMO.consumer.email)).filter((r) => r.revoked_at === null)).toEqual([]);
      // Exactly one failed bump so far: one reuse detection, three attempts, one counted failure (not three).
      const metrics = await flaky.get(MetricsRegistry).render();
      expect(metrics.body).toMatch(/aliceut_auth_revocation_bump_failures_total 1\b/);
      await request(flaky.getHttpServer() as App).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(rotated)!}`).expect(401);
      await flaky.close();
    });
  });

  describe('seller-claims reader throwing', () => {
    it('should leave no orphan session on login and no revoked family or rotated session on refresh', async () => {
      const ok = await login(DEMO.seller.email, DEMO.seller.password, 'SELLER').expect(200);
      const failing = await bootVariant({ overrides: [{ token: SELLER_CLAIMS_READER, value: { findByUserId: () => Promise.reject(new Error('seller schema down')) } }] });
      const before = await sessionRows(DEMO.seller.email);

      const loginRes = await request(failing.getHttpServer() as App).post('/api/v1/auth/login').send({ email: DEMO.seller.email, password: DEMO.seller.password, portal: 'SELLER' });
      const refreshRes = await request(failing.getHttpServer() as App).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(ok)!}`);

      expect(loginRes.status).toBe(500);
      expect(refreshRes.status).toBe(500);
      expect(refreshRes.headers['set-cookie']).toBeUndefined();
      const after = await sessionRows(DEMO.seller.email);
      expect(after).toHaveLength(before.length);
      expect(after.map((r) => r.revoked_at === null)).toEqual(before.map((r) => r.revoked_at === null));
      // The presented token was never consumed: it still rotates once the reader is back.
      await request(http()).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(ok)!}`).expect(200);
      await failing.close();
    });
  });

  describe('a pool of 2 connections', () => {
    it('should rotate many seller sessions concurrently without deadlocking: the transaction takes one connection and reads nothing else', async () => {
      const tiny = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [], poolSize: 2, connectTimeoutMS: 5000 }).initialize();
      const small = await bootVariant({ dataSource: tiny });
      const cookies: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        cookies.push(refreshCookie(await login(DEMO.seller.email, DEMO.seller.password, 'SELLER').expect(200))!);
      }

      const results = await Promise.all(cookies.map((c) => request(small.getHttpServer() as App).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${c}`)));

      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
      await small.close();
      await tiny.destroy();
    }, 60_000);
  });

  describe('hashing capacity', () => {
    it('should answer 503 with Retry-After when the hash queue is full, instead of queueing without bound', async () => {
      const busy = await bootVariant({ config: { AUTH_HASH_CONCURRENCY: 1, AUTH_HASH_QUEUE_LIMIT: 0 } });
      const attempts = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          request(busy.getHttpServer() as App).post('/api/v1/auth/login').set('X-Forwarded-For', `192.0.2.${String(i + 1)}`).send({ email: `flood-${String(i)}@aliceut.dev`, password: 'Whatever123!', portal: 'BUYER' }),
        ),
      );

      const statuses = attempts.map((r) => r.status);
      expect(statuses).toContain(401);
      expect(statuses).toContain(503);
      const rejected = attempts.find((r) => r.status === 503)!;
      expect(Number(rejected.headers['retry-after'])).toBeGreaterThan(0);
      await busy.close();
    }, 60_000);
  });

  describe('response headers on every /auth route', () => {
    it('should send Cache-Control: no-store on success and on error', async () => {
      const ok = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);
      const bad = await login(DEMO.consumer.email, 'wrong-password-1', 'BUYER').expect(401);
      const refreshed = await request(http()).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(ok)!}`).expect(200);
      const out = await request(http()).post('/api/v1/auth/logout').expect(204);

      for (const res of [ok, bad, refreshed, out]) {
        expect(res.headers['cache-control']).toBe('no-store');
      }
    });
  });

  describe('refresh: Origin check', () => {
    it('should answer 403 for a foreign Origin and leave the session usable, and 200 for the allowed one', async () => {
      const s = await login(DEMO.consumer.email, DEMO.consumer.password, 'BUYER').expect(200);

      await request(http()).post('/api/v1/auth/refresh').set('Origin', 'https://evil.example').set('Cookie', `refreshToken=${refreshCookie(s)!}`).expect(403);
      await request(http()).post('/api/v1/auth/refresh').set('Origin', 'http://localhost:4200').set('Cookie', `refreshToken=${refreshCookie(s)!}`).expect(200);
    });
  });

  describe('JwtAuthGuard against the real Redis store', () => {
    it('should reject an expired token and a token signed with another secret', async () => {
      const claims = { sub: 'x', roles: ['BUYER'], email_verified: true, account_type: 'B2C', seller_kyc_status: null, seller_suspension_status: null };
      const now = Math.floor(Date.now() / 1000);
      const expired = await new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setIssuer('aliceut-ecom-api').setAudience('aliceut-ecom').setIssuedAt(now - 2000).setExpirationTime(now - 1000).sign(new TextEncoder().encode(JWT_SECRET));
      const foreign = await new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setIssuer('aliceut-ecom-api').setAudience('aliceut-ecom').setIssuedAt(now).setExpirationTime(now + 900).sign(new TextEncoder().encode('f'.repeat(48)));

      await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${expired}`).expect(401);
      await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${foreign}`).expect(401);
    });
  });
});
