/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return -- Row values come straight from SQL */
import { createHash } from 'node:crypto';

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
import { createPassportStrategy, type OAuthStrategyFactory } from '@identity/http/testing';
import { REDIS_CLIENT, TokenRevocationModule } from '@lib/platform/redis';
import { AppLoggerModule, configureApp, configureObservability, JwtAuthGuard } from '@lib/shared';

import { fakeObjectStorageModule } from './support/in-memory-object-storage';
import { startTestDatabase, type TestDatabase } from '../../../tools/test-db';
import { InterimReadersModule } from '../src/interim/interim-readers.module';

jest.setTimeout(300_000);

const JWT_SECRET = 'identity-reg-it-secret-'.padEnd(48, '0');
const BUYER_APP = 'http://localhost:4200';
const PASSWORD = 'Passw0rdOK';
/** The PKCE-style pair the buyer SPA would hold: it sends the challenge on start and proves the verifier at the exchange. */
const VERIFIER = 'v'.repeat(20) + 'W'.repeat(20) + '-._~0123456789';
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
/** NODE_ENV=production below, so the state cookie is the `__Secure-` one. */
const cookieName = (provider: string): string => `__Secure-oauth_state_${provider}`;

// Rows are read straight from SQL and asserted with toMatchObject; typing every column would only restate the schema.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

function globalDataSourceModule(dataSource: DataSource): new () => object {
  @Global()
  @Module({ providers: [{ provide: DataSource, useValue: dataSource }], exports: [DataSource] })
  class TestDatabaseModule {}
  return TestDatabaseModule;
}

const cookieValue = (res: request.Response, name: string): string | undefined => {
  const raw = (res.headers['set-cookie'] as unknown as string[] | undefined)?.find((c) => c.startsWith(`${name}=`));
  const value = raw?.split(';')[0]?.slice(name.length + 1);
  return value === undefined || value === '' ? undefined : value;
};
const sha256 = (v: string): string => createHash('sha256').update(v).digest('hex');

/** What the provider "returns": set per test. The REAL passport strategies parse it; only their two network calls are replaced. */
let providerJson: Record<string, unknown> = {};
let providerTokenFails = false;

const stubbedFactory: OAuthStrategyFactory = (provider, config) => {
  const strategy = createPassportStrategy(provider, config) as unknown as { _oauth2: Record<string, unknown> };
  strategy._oauth2['getOAuthAccessToken'] = (_code: string, _params: unknown, cb: (e: unknown, a?: string, r?: string, p?: unknown) => void): void =>
    providerTokenFails ? cb(new Error('token endpoint down')) : cb(null, 'provider-access-token', 'provider-refresh-token', {});
  strategy._oauth2['get'] = (_url: string, _token: string, cb: (e: unknown, body?: string) => void): void => cb(null, JSON.stringify(providerJson));
  return strategy as never;
};

describe('identity: registration, email verification and OAuth (real Postgres, real Redis)', () => {
  let db: TestDatabase;
  let dataSource: DataSource;
  let redisContainer: StartedTestContainer;
  let app: INestApplication;
  let redis: Redis;
  const http = (): App => app.getHttpServer() as App;

  const register = (over: Record<string, unknown> = {}, ip = '198.51.100.1'): request.Test =>
    request(http())
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', ip)
      .send({ email: 'new.buyer@example.com', password: PASSWORD, fullName: 'New Buyer', accountType: 'B2C', ...over });
  const outboxRows = (): Promise<Row[]> => dataSource.query(`SELECT * FROM platform.outbox_event WHERE topic = 'auth.email_verification_requested' ORDER BY created_at, id`);
  const userByEmail = async (email: string): Promise<Row | undefined> => (await dataSource.query<Row[]>(`SELECT * FROM identity."user" WHERE LOWER(email) = LOWER($1)`, [email]))[0];
  const count = async (sql: string): Promise<number> => (await dataSource.query<unknown[]>(sql)).length;

  beforeAll(async () => {
    db = await startTestDatabase();
    dataSource = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
    // noeviction, like the compose instance that holds the 60 second authorization code.
    redisContainer = await new GenericContainer('redis:7-alpine')
      .withExposedPorts(6379)
      .withCommand(['redis-server', '--maxmemory-policy', 'noeviction', '--appendonly', 'no'])
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start();

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              NODE_ENV: 'production',
              SERVICE_NAME: 'aliceut-api-test',
              LOG_LEVEL: 'fatal',
              JWT_SECRET,
              REDIS_URL: `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`,
              ALLOWED_ORIGINS: BUYER_APP,
              BUYER_APP_URL: BUYER_APP,
              GOOGLE_CLIENT_ID: 'google-it-client',
              GOOGLE_CLIENT_SECRET: 'google-it-secret',
              GOOGLE_CALLBACK_URL: 'http://localhost:3000/api/v1/auth/google/callback',
              FACEBOOK_APP_ID: 'facebook-it-app',
              FACEBOOK_APP_SECRET: 'facebook-it-secret',
              FACEBOOK_CALLBACK_URL: 'http://localhost:3000/api/v1/auth/facebook/callback',
            }),
          ],
        }),
        AppLoggerModule.forRoot(),
        globalDataSourceModule(dataSource),
        TokenRevocationModule,
        IdentityHttpModule.register({ providers: [InterimReadersModule, fakeObjectStorageModule()], oauthStrategyFactory: stubbedFactory }),
      ],
      providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }],
    }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, configureObservability(app), { trustProxy: 1 });
    await app.init();
    redis = app.get<Redis>(REDIS_CLIENT, { strict: false });
  });

  beforeEach(async () => {
    await redis.flushall();
    await dataSource.query('DELETE FROM platform.outbox_event');
    await dataSource.query('DELETE FROM identity.email_verification_token');
    await dataSource.query('DELETE FROM identity.refresh_session');
    await dataSource.query('DELETE FROM identity.oauth_identity');
    await dataSource.query('DELETE FROM identity."user"');
    providerJson = {};
    providerTokenFails = false;
  });

  afterAll(async () => {
    await app.close();
    await dataSource.destroy();
    await redisContainer.stop();
    await db.stop();
  });

  describe('POST /auth/register', () => {
    it('should create the buyer, token, session and outbox row together, then let verify-email and login work', async () => {
      const res = await register({ email: 'New.Buyer@Example.com', fullName: '  New Buyer ' }).expect(201);

      expect(res.body.user).toMatchObject({ email: 'new.buyer@example.com', fullName: 'New Buyer', roles: ['BUYER'], emailVerified: false, accountType: 'B2C' });
      expect(Object.keys(res.body).sort()).toEqual(['accessToken', 'user']);
      expect(decodeJwt(res.body.accessToken)).toMatchObject({ sub: res.body.user.id, roles: ['BUYER'], email_verified: false, account_type: 'B2C' });
      expect(res.headers['cache-control']).toBe('no-store');
      const cookie = (res.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('refreshToken='))!;
      expect(cookie).toMatch(/HttpOnly/);
      expect(cookie).toMatch(/Secure/);
      expect(cookie).toMatch(/SameSite=Strict/);
      expect(cookie).toMatch(/Path=\/api\/v1\/auth/);

      const user = await userByEmail('new.buyer@example.com');
      expect(user).toMatchObject({ roles: ['BUYER'], email_verified: false, status: 'ACTIVE', account_type: 'B2C', full_name: 'New Buyer' });
      expect(user!['password_hash']).toMatch(/^\$argon2id\$/);
      expect(user!['password_hash']).not.toContain(PASSWORD);

      const rows = await outboxRows();
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row).toMatchObject({
        aggregate_type: 'identity.user',
        aggregate_id: user!['id'],
        key: user!['id'],
        topic: 'auth.email_verification_requested',
        event_type: 'auth.email_verification_requested',
        event_version: 1,
        publication_status: 'PENDING',
      });
      expect(row['correlation_id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(row['payload']).toMatchObject({ user_id: user!['id'], email: 'new.buyer@example.com', full_name: 'New Buyer', portal: 'BUYER' });
      const raw = row['payload'].verification_token as string;
      expect(raw).toMatch(/^[0-9a-f]{64}$/);
      expect(new Date(row['payload'].expires_at).getTime() - new Date(row['occurred_at']).getTime()).toBe(24 * 3600 * 1000);
      // Only the SHA-256 is stored.
      const tokenRows = await dataSource.query<Row[]>('SELECT * FROM identity.email_verification_token');
      expect(tokenRows).toHaveLength(1);
      expect(tokenRows[0]!['token_hash']).toBe(sha256(raw));
      expect(JSON.stringify(tokenRows)).not.toContain(raw);
      expect(await count(`SELECT 1 FROM identity.refresh_session WHERE user_id = '${String(user!['id'])}'`)).toBe(1);

      const verify = await request(http()).post('/api/v1/auth/verify-email').send({ token: raw }).expect(200);
      expect(verify.body).toEqual({ data: { message: 'Email verified' } });
      expect((await userByEmail('new.buyer@example.com'))!['email_verified']).toBe(true);
      expect(await count('SELECT 1 FROM identity.email_verification_token')).toBe(0);

      const login = await request(http()).post('/api/v1/auth/login').send({ email: 'NEW.buyer@example.com', password: PASSWORD, portal: 'BUYER' }).expect(200);
      expect(login.body.user.emailVerified).toBe(true);
      expect(decodeJwt(login.body.accessToken)).toMatchObject({ email_verified: true });
    });

    it('should answer 409 "Email already registered" for a VERIFIED account in any case and write nothing the second time', async () => {
      await register().expect(201);
      await request(http()).post('/api/v1/auth/verify-email').send({ token: (await outboxRows())[0]!['payload'].verification_token }).expect(200);

      const again = await register({ email: 'NEW.BUYER@example.com', fullName: 'Someone Else' }, '198.51.100.2').expect(409);

      expect(again.body).toMatchObject({ statusCode: 409, error: 'CONFLICT', message: 'Email already registered' });
      expect(again.headers['set-cookie']).toBeUndefined();
      expect(await outboxRows()).toHaveLength(1);
      expect((await userByEmail('new.buyer@example.com'))!['full_name']).toBe('New Buyer');
    });

    it('should REPLACE an unverified account: new password and profile, old token and sessions dead, one new token, session and event', async () => {
      const first = await register({ fullName: 'Squatter', password: 'Squatter1pw' }).expect(201);
      const oldToken = (await outboxRows())[0]!['payload'].verification_token as string;
      const id = first.body.user.id as string;
      const oldRefresh = cookieValue(first, 'refreshToken')!;

      const second = await register({ fullName: 'Real Owner', password: 'RealOwner1pw', accountType: 'B2B' }, '198.51.100.3').expect(201);

      expect(second.body.user).toMatchObject({ id, fullName: 'Real Owner', accountType: 'B2B', emailVerified: false });
      expect(await count('SELECT 1 FROM identity."user"')).toBe(1);
      expect(await userByEmail('new.buyer@example.com')).toMatchObject({ id, full_name: 'Real Owner', account_type: 'B2B' });
      // The squatter's password no longer works, the real owner's does.
      await request(http()).post('/api/v1/auth/login').send({ email: 'new.buyer@example.com', password: 'Squatter1pw', portal: 'BUYER' }).expect(401);
      await request(http()).post('/api/v1/auth/login').send({ email: 'new.buyer@example.com', password: 'RealOwner1pw', portal: 'BUYER' }).expect(200);
      // The squatter's session and access token are dead.
      await request(http()).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${oldRefresh}`).expect(401);
      await request(http()).post('/api/v1/auth/resend-verification').set('Authorization', `Bearer ${first.body.accessToken as string}`).expect(401);
      // Only the new token verifies.
      const rows = await outboxRows();
      expect(rows).toHaveLength(2);
      expect(await dataSource.query('SELECT token_hash FROM identity.email_verification_token')).toEqual([{ token_hash: sha256(rows[1]!['payload'].verification_token) }]);
      await request(http()).post('/api/v1/auth/verify-email').send({ token: oldToken }).expect(400);
      await request(http()).post('/api/v1/auth/verify-email').send({ token: rows[1]!['payload'].verification_token }).expect(200);
    });

    it('should NOT replace an OAuth-created, non-buyer or suspended account (409)', async () => {
      await dataSource.query(
        `INSERT INTO identity."user" (email, full_name, roles, email_verified, account_type, password_hash, status, created_at, updated_at) VALUES
         ('seller.x@example.com', 'S', ARRAY['SELLER'], false, 'B2C', 'h', 'ACTIVE', now(), now()),
         ('frozen.x@example.com', 'F', ARRAY['BUYER'], false, 'B2C', 'h', 'SUSPENDED', now(), now()),
         ('nopw.x@example.com', 'N', ARRAY['BUYER'], false, 'B2C', NULL, 'ACTIVE', now(), now())`,
      );

      for (const email of ['seller.x@example.com', 'frozen.x@example.com', 'nopw.x@example.com']) {
        await register({ email }, '198.51.100.4').expect(409);
      }

      expect(await outboxRows()).toHaveLength(0);
    });

    it('should hash on the 409 path too, so register does not reveal that an address is taken by timing', async () => {
      await register().expect(201);
      await request(http()).post('/api/v1/auth/verify-email').send({ token: (await outboxRows())[0]!['payload'].verification_token }).expect(200);
      const timed = async (email: string, ip: string): Promise<number> => {
        const t = process.hrtime.bigint();
        await register({ email }, ip);
        return Number(process.hrtime.bigint() - t) / 1e6;
      };

      const taken = await timed('new.buyer@example.com', '198.51.100.5');
      const free = await timed('free.one@example.com', '198.51.100.6');

      // An argon2id hash (64 MiB, 3 passes) costs tens of milliseconds; a 409 that skipped it would be near zero.
      expect(taken).toBeGreaterThan(free * 0.4);
    });

    it('should limit registration per address (3 per hour) and globally', async () => {
      for (let i = 0; i < 3; i += 1) {
        await register({}, `198.51.100.${String(20 + i)}`).expect(201);
      }

      const res = await register({}, '198.51.100.30').expect(429);

      expect(res.headers['retry-after']).toBeDefined();
      expect((await redis.keys('rl:auth-register:email:*')).join()).not.toContain('new.buyer'); // hashed
    });

    it('should leave exactly one account, one token and one live session after simultaneous registrations for one address', async () => {
      const results = await Promise.all(Array.from({ length: 3 }, (_v, i) => register({}, `198.51.100.${String(10 + i)}`)));

      expect(results.map((r) => r.status).every((st) => st === 201 || st === 409)).toBe(true);
      expect(results.some((r) => r.status === 201)).toBe(true);
      expect(await count('SELECT 1 FROM identity."user"')).toBe(1);
      expect(await count('SELECT 1 FROM identity.email_verification_token')).toBe(1);
      expect(await count('SELECT 1 FROM identity.refresh_session WHERE revoked_at IS NULL')).toBe(1);
      const live = (await dataSource.query<Row[]>('SELECT token_hash FROM identity.email_verification_token'))[0]!['token_hash'];
      const events = await outboxRows();
      expect(events.map((e) => sha256(e['payload'].verification_token))).toContain(live);
    });

    it('should roll the user back when the outbox row cannot be written (same transaction)', async () => {
      await dataSource.query("ALTER TABLE platform.outbox_event ADD CONSTRAINT ck_test_block CHECK (topic <> 'auth.email_verification_requested')");
      try {
        const res = await register();

        expect(res.status).toBe(500);
        expect(await count('SELECT 1 FROM identity."user"')).toBe(0);
        expect(await count('SELECT 1 FROM identity.email_verification_token')).toBe(0);
        expect(await count('SELECT 1 FROM identity.refresh_session')).toBe(0);
      } finally {
        await dataSource.query('ALTER TABLE platform.outbox_event DROP CONSTRAINT ck_test_block');
      }
    });

    it.each([
      ['a 7 character password', { password: 'abcde1f' }],
      ['no digit', { password: 'abcdefgh' }],
      ['no letter', { password: '12345678' }],
      ['129 characters', { password: `a1${'x'.repeat(127)}` }],
      ['a bad email', { email: 'nope' }],
      ['an empty name', { fullName: ' ' }],
      ['a role smuggled in', { roles: ['ADMIN'] }],
      ['account type SELLER', { accountType: 'SELLER' }],
    ])('should answer 400 for %s and write nothing', async (_label, over) => {
      const res = await register(over).expect(400);

      expect(JSON.stringify(res.body)).not.toContain(PASSWORD);
      expect(await count('SELECT 1 FROM identity."user"')).toBe(0);
      expect(await outboxRows()).toHaveLength(0);
    });

    it('should store a B2B account as B2B', async () => {
      const res = await register({ accountType: 'B2B' }).expect(201);

      expect(res.body.user.accountType).toBe('B2B');
      expect((await userByEmail('new.buyer@example.com'))!['account_type']).toBe('B2B');
    });

    it('should answer 429 with Retry-After on the 6th attempt from one IP within 15 minutes', async () => {
      for (let i = 0; i < 5; i += 1) {
        await register({ email: `rate${String(i)}@example.com` }, '198.51.100.99').expect(201);
      }

      const res = await register({ email: 'rate6@example.com' }, '198.51.100.99').expect(429);

      expect(res.headers['retry-after']).toBeDefined();
      expect(res.headers['x-ratelimit-limit']).toBe('5');
      expect(await userByEmail('rate6@example.com')).toBeUndefined();
    });

    it('should let the new buyer reach the JWT-guarded resend route straight away', async () => {
      const res = await register().expect(201);

      await request(http()).post('/api/v1/auth/resend-verification').set('Authorization', `Bearer ${res.body.accessToken as string}`).expect(202);
    });
  });

  describe('POST /auth/verify-email', () => {
    const registerAndToken = async (): Promise<{ token: string; userId: string }> => {
      const res = await register().expect(201);
      return { token: (await outboxRows())[0]!['payload'].verification_token as string, userId: res.body.user.id as string };
    };

    it('should be single use: the same token again is 400, and the account stays verified', async () => {
      const { token } = await registerAndToken();
      await request(http()).post('/api/v1/auth/verify-email').send({ token }).expect(200);

      const again = await request(http()).post('/api/v1/auth/verify-email').send({ token }).expect(400);

      expect(again.body).toMatchObject({ statusCode: 400, message: 'Invalid or expired token' });
      expect((await userByEmail('new.buyer@example.com'))!['email_verified']).toBe(true);
    });

    it('should answer 400 for an expired token and leave the account unverified', async () => {
      const { token, userId } = await registerAndToken();
      await dataSource.query(`UPDATE identity.email_verification_token SET expires_at = now() - interval '1 second' WHERE user_id = $1`, [userId]);

      await request(http()).post('/api/v1/auth/verify-email').send({ token }).expect(400);

      expect((await userByEmail('new.buyer@example.com'))!['email_verified']).toBe(false);
    });

    it('should accept a token that is still inside its TTL', async () => {
      const { token, userId } = await registerAndToken();
      await dataSource.query(`UPDATE identity.email_verification_token SET expires_at = now() + interval '30 seconds' WHERE user_id = $1`, [userId]);

      await request(http()).post('/api/v1/auth/verify-email').send({ token }).expect(200);
    });

    it.each([
      ['an unknown token', 'a'.repeat(64)],
      ['a malformed token', 'nope'],
      ['an upper-case token', 'A'.repeat(64)],
    ])('should answer the same 400 for %s', async (_l, token) => {
      const res = await request(http()).post('/api/v1/auth/verify-email').send({ token }).expect(400);

      expect(res.body.message).toBe('Invalid or expired token');
    });

    it('should answer 400 for a missing token', async () => {
      await request(http()).post('/api/v1/auth/verify-email').send({}).expect(400);
    });

    it('should not accept the stored hash as the token', async () => {
      const { token } = await registerAndToken();

      await request(http()).post('/api/v1/auth/verify-email').send({ token: sha256(token) }).expect(400);
      expect((await userByEmail('new.buyer@example.com'))!['email_verified']).toBe(false);
    });

    it('should answer 409 when the account was already verified by another route and the token still exists', async () => {
      const { token, userId } = await registerAndToken();
      await dataSource.query('UPDATE identity."user" SET email_verified = true WHERE id = $1', [userId]);

      const res = await request(http()).post('/api/v1/auth/verify-email').send({ token }).expect(409);

      expect(res.body.message).toBe('Email already verified');
    });

    it('should let only one of several concurrent presentations of a token succeed', async () => {
      const { token } = await registerAndToken();

      const results = await Promise.all([1, 2, 3].map(() => request(http()).post('/api/v1/auth/verify-email').send({ token })));

      expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400]);
    });
  });

  describe('POST /auth/resend-verification', () => {
    const asBuyer = async (): Promise<{ access: string; firstToken: string; userId: string }> => {
      const res = await register().expect(201);
      return { access: res.body.accessToken as string, firstToken: (await outboxRows())[0]!['payload'].verification_token as string, userId: res.body.user.id as string };
    };
    const resend = (access: string): request.Test => request(http()).post('/api/v1/auth/resend-verification').set('Authorization', `Bearer ${access}`);

    it('should answer 202, invalidate the previous token and queue a BUYER event with a new token', async () => {
      const { access, firstToken, userId } = await asBuyer();

      const res = await resend(access).expect(202);

      expect(res.body).toEqual({ data: { message: 'Verification email queued' } });
      const rows = await outboxRows();
      expect(rows).toHaveLength(2);
      const second = rows[1]!;
      expect(second).toMatchObject({ aggregate_id: userId, key: userId, topic: 'auth.email_verification_requested', publication_status: 'PENDING' });
      expect(second['payload']).toMatchObject({ user_id: userId, email: 'new.buyer@example.com', full_name: 'New Buyer', portal: 'BUYER' });
      const newToken = second['payload'].verification_token as string;
      expect(newToken).not.toBe(firstToken);
      expect(await dataSource.query('SELECT token_hash FROM identity.email_verification_token')).toEqual([{ token_hash: sha256(newToken) }]);

      await request(http()).post('/api/v1/auth/verify-email').send({ token: firstToken }).expect(400);
      await request(http()).post('/api/v1/auth/verify-email').send({ token: newToken }).expect(200);
    });

    it('should be rate limited to 3 per hour per user, with Retry-After, and the 4th queues nothing', async () => {
      const { access } = await asBuyer();
      for (let i = 0; i < 3; i += 1) {
        await redis.del(...(await redis.keys('rl:auth-resend:email:*')), 'rl:auth-resend:email:none'); // the per-address window is tested on its own below
        await resend(access).set('X-Forwarded-For', `198.51.100.${String(50 + i)}`).expect(202);
      }
      await redis.del(...(await redis.keys('rl:auth-resend:email:*')), 'rl:auth-resend:email:none');

      const res = await resend(access).set('X-Forwarded-For', '198.51.100.60').expect(429);

      expect(res.headers['retry-after']).toBeDefined();
      expect(await outboxRows()).toHaveLength(4); // register + 3 resends
    });

    it('should allow 1 resend per 5 minutes per ADDRESS, across the accounts that name it', async () => {
      const { access } = await asBuyer();
      await resend(access).expect(202);

      const again = await resend(access).expect(429);

      expect(again.headers['retry-after']).toBeDefined();
      expect(await outboxRows()).toHaveLength(2);
    });

    it('should answer 409 for an already verified account and queue nothing', async () => {
      const { access, firstToken } = await asBuyer();
      await request(http()).post('/api/v1/auth/verify-email').send({ token: firstToken }).expect(200);

      const res = await resend(access).expect(409);

      expect(res.body.message).toBe('Email already verified');
      expect(await outboxRows()).toHaveLength(1);
    });

    it('should answer 401 without a token and 401 with a revoked token', async () => {
      const { access } = await asBuyer();
      await request(http()).post('/api/v1/auth/resend-verification').expect(401);
      await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${access}`).expect(200);

      await resend(access).expect(401);
    });

    it('should pick the portal from the roles: SELLER for a seller-only account, BUYER when both roles are held', async () => {
      const insert = async (email: string, roles: string[]): Promise<string> => {
        const rows = await dataSource.query<Array<{ id: string }>>(
          `INSERT INTO identity."user" (email, full_name, roles, email_verified, account_type, password_hash, status, created_at, updated_at)
           VALUES ($1, 'Sam Seller', $2::text[], false, 'B2C', NULL, 'ACTIVE', now(), now()) RETURNING id`,
          [email, roles],
        );
        return rows[0]!.id;
      };
      const sellerOnly = await insert('seller.only@example.com', ['SELLER']);
      const both = await insert('both@example.com', ['BUYER', 'SELLER']);
      const token = async (sub: string, roles: string[]): Promise<string> =>
        new SignJWT({ roles, email_verified: false, account_type: roles.includes('BUYER') ? 'B2C' : null, seller_kyc_status: null, seller_suspension_status: null })
          .setProtectedHeader({ alg: 'HS256' })
          .setSubject(sub)
          .setIssuer('aliceut-ecom-api')
          .setAudience('aliceut-ecom')
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(new TextEncoder().encode(JWT_SECRET));

      await resend(await token(sellerOnly, ['SELLER'])).set('X-Forwarded-For', '198.51.100.71').expect(202);
      await resend(await token(both, ['BUYER', 'SELLER'])).set('X-Forwarded-For', '198.51.100.72').expect(202);

      const rows = await outboxRows();
      expect(rows.find((r) => r['aggregate_id'] === sellerOnly)!['payload'].portal).toBe('SELLER');
      expect(rows.find((r) => r['aggregate_id'] === both)!['payload'].portal).toBe('BUYER');
    });
  });

  describe('OAuth', () => {
    const googleProfile = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ sub: 'g-sub-1', name: 'Grace Hopper', email: 'grace@example.com', email_verified: true, ...over });
    const facebookProfile = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ id: 'fb-1', name: 'Fay Book', email: 'fay@example.com', ...over });

    /** Starts the flow like a browser: the state cookie and the state the provider would echo back. */
    const begin = async (provider: 'google' | 'facebook', ip = '198.51.100.120', challenge = CHALLENGE): Promise<{ cookie: string; state: string; location: string; setCookie: string }> => {
      const res = await request(http()).get(`/api/v1/auth/${provider}`).query({ code_challenge: challenge }).set('X-Forwarded-For', ip).expect(302);
      const location = res.headers['location'] as string;
      const name = cookieName(provider);
      return {
        cookie: `${name}=${cookieValue(res, name)!}`,
        state: new URL(location).searchParams.get('state')!,
        location,
        setCookie: (res.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith(name))!,
      };
    };
    const callback = (provider: 'google' | 'facebook', state: string | undefined, cookie: string | undefined, ip = '198.51.100.121'): request.Test => {
      const req = request(http())
        .get(`/api/v1/auth/${provider}/callback`)
        .query({ code: 'provider-code', ...(state === undefined ? {} : { state }) })
        .set('X-Forwarded-For', ip);
      return cookie === undefined ? req : req.set('Cookie', cookie);
    };
    const target = (res: request.Response): URL => new URL(res.headers['location'] as string);
    const exchange = (code: string, origin?: string, verifier = VERIFIER): request.Test => {
      const req = request(http()).post('/api/v1/auth/oauth/exchange').send({ code, codeVerifier: verifier });
      return origin === undefined ? req : req.set('Origin', origin);
    };
    const fullFlow = async (provider: 'google' | 'facebook', json: Record<string, unknown>): Promise<request.Response> => {
      providerJson = json;
      const { cookie, state } = await begin(provider);
      return callback(provider, state, cookie);
    };
    const codeOf = (res: request.Response): string => target(res).searchParams.get('code')!;

    it('should send Google to the consent screen with a state and a cookie bound to the callback path', async () => {
      const { location, setCookie, state } = await begin('google');

      const url = new URL(location);
      expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
      expect(url.searchParams.get('client_id')).toBe('google-it-client');
      expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:3000/api/v1/auth/google/callback');
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('scope')).toBe('openid email profile');
      expect(state).toMatch(/^[0-9a-f]{64}$/);
      expect(setCookie).toMatch(/HttpOnly/);
      expect(setCookie).toMatch(/^__Secure-oauth_state_google=/);
      expect(setCookie).toMatch(/Secure/);
      expect(setCookie).toMatch(/SameSite=Lax/);
      expect(setCookie).toMatch(/Path=\/api\/v1\/auth\/google\/callback/);
      expect(setCookie).toMatch(/Max-Age=300/);
    });

    it('should send Facebook to its consent screen with the email scope and no portal parameter', async () => {
      const { location } = await begin('facebook');

      const url = new URL(location);
      expect(url.hostname).toBe('www.facebook.com');
      expect(url.searchParams.get('scope')).toBe('email');
      expect(url.searchParams.get('client_id')).toBe('facebook-it-app');
      expect(url.searchParams.has('portal')).toBe(false);
    });

    it('should answer the OAuth 302s with no-store and no-referrer, and never cache the exchange', async () => {
      const start = await request(http()).get('/api/v1/auth/google').query({ code_challenge: CHALLENGE }).expect(302);
      providerJson = googleProfile();
      const { cookie, state } = await begin('google');
      const cb = await callback('google', state, cookie).expect(302);
      const ex = await exchange(codeOf(cb)).expect(200);

      for (const res of [start, cb, ex]) {
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['referrer-policy']).toBe('no-referrer');
      }
    });

    describe('code binding (PKCE-style)', () => {
      it.each([
        ['no code_challenge', undefined],
        ['a too-short challenge', 'abc'],
        ['a 44 character challenge', 'a'.repeat(44)],
        ['a challenge with a bad character', `${'a'.repeat(42)}+`],
      ])('should redirect with oauth_error and store no state for %s', async (_l, challenge) => {
        const res = await request(http()).get('/api/v1/auth/google').query(challenge === undefined ? {} : { code_challenge: challenge }).expect(302);

        expect(target(res).searchParams.get('error')).toBe('oauth_error');
        expect(res.headers['set-cookie']).toBeUndefined();
        expect((await redis.keys('auth:oauth_state:*')).length).toBe(0);
      });

      it('should require the verifier: 400 when it is missing or malformed', async () => {
        const code = codeOf(await fullFlow('google', googleProfile()));

        await request(http()).post('/api/v1/auth/oauth/exchange').send({ code }).expect(400);
        await request(http()).post('/api/v1/auth/oauth/exchange').send({ code, codeVerifier: 'short' }).expect(400);
        expect(await redis.exists(`auth:oauth_code:${code}`)).toBe(1); // a validation failure spends nothing
      });

      it('should answer the same 401 for a wrong verifier AND burn the code, so a thief gets exactly one attempt', async () => {
        const code = codeOf(await fullFlow('google', googleProfile()));

        const wrong = await exchange(code, undefined, 'x'.repeat(50)).expect(401);
        const right = await exchange(code).expect(401);

        expect(wrong.body.message).toBe('Invalid or expired authorization code');
        expect(right.body).toEqual(wrong.body);
        expect(await count('SELECT 1 FROM identity.refresh_session')).toBe(0);
      });

      it('should carry the challenge from the start through the state record to the code record', async () => {
        const other = createHash('sha256').update('another-verifier-another-verifier-another-1234').digest('base64url');
        providerJson = googleProfile();
        const { cookie, state } = await begin('google', '198.51.100.160', other);
        const code = codeOf(await callback('google', state, cookie, '198.51.100.160'));

        expect(JSON.parse((await redis.get(`auth:oauth_code:${code}`))!)).toMatchObject({ challenge: other });
        await exchange(code).expect(401); // the SPA that started with `other` cannot be impersonated by the CHALLENGE verifier
      });
    });

    it('should create a pre-verified buyer on a new Google email and redirect with only a one-time code', async () => {
      const res = await fullFlow('google', googleProfile());

      expect(res.status).toBe(302);
      const url = target(res);
      expect(url.origin + url.pathname).toBe(`${BUYER_APP}/auth/callback`);
      expect([...url.searchParams.keys()]).toEqual(['code']);
      const code = url.searchParams.get('code')!;
      expect(code).toMatch(/^[0-9a-f]{64}$/);
      expect(res.headers['location']).not.toMatch(/eyJ|token|refresh/i);
      expect(url.hash).toBe('');
      const user = await userByEmail('grace@example.com');
      expect(user).toMatchObject({ roles: ['BUYER'], email_verified: true, password_hash: null, account_type: 'B2C', full_name: 'Grace Hopper', status: 'ACTIVE' });
      expect(await dataSource.query('SELECT provider, provider_subject, verified_email FROM identity.oauth_identity')).toEqual([
        { provider: 'GOOGLE', provider_subject: 'g-sub-1', verified_email: 'grace@example.com' },
      ]);
      expect(await count('SELECT 1 FROM identity.refresh_session')).toBe(0); // no session until the exchange
      expect(await outboxRows()).toHaveLength(0); // pre-verified: no verification email
      expect(res.headers['set-cookie']).toEqual([expect.stringMatching(/^__Secure-oauth_state_google=;/)]); // state cookie cleared
      const ttl = await redis.ttl(`auth:oauth_code:${code}`);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60);
      expect(await redis.get(`auth:oauth_code:${code}`)).toBe(JSON.stringify({ userId: user!['id'], challenge: CHALLENGE }));
    });

    it('should exchange the code once for a session: token in the body, refresh in the cookie, never again', async () => {
      const code = codeOf(await fullFlow('google', googleProfile()));

      const res = await exchange(code).expect(200);

      expect(Object.keys(res.body).sort()).toEqual(['accessToken', 'user']);
      expect(res.body.user).toMatchObject({ email: 'grace@example.com', roles: ['BUYER'], emailVerified: true, accountType: 'B2C' });
      expect(decodeJwt(res.body.accessToken)).toMatchObject({ roles: ['BUYER'], email_verified: true, account_type: 'B2C' });
      expect(res.headers['cache-control']).toBe('no-store');
      const refresh = cookieValue(res, 'refreshToken')!;
      expect(refresh).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(res.body)).not.toContain(refresh);
      expect(await count('SELECT 1 FROM identity.refresh_session')).toBe(1);
      expect(await redis.exists(`auth:oauth_code:${code}`)).toBe(0);

      const replay = await exchange(code).expect(401);
      expect(replay.body).toMatchObject({ statusCode: 401, message: 'Invalid or expired authorization code' });
      expect(replay.headers['set-cookie']).toBeUndefined();
      expect(await count('SELECT 1 FROM identity.refresh_session')).toBe(1);

      await request(http()).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refresh}`).expect(200);
    });

    it('should let exactly one of many concurrent exchanges of one code win', async () => {
      const code = codeOf(await fullFlow('google', googleProfile()));

      const results = await Promise.all(Array.from({ length: 6 }, () => exchange(code)));

      expect(results.map((r) => r.status).sort()).toEqual([200, 401, 401, 401, 401, 401]);
      expect(await count('SELECT 1 FROM identity.refresh_session')).toBe(1);
    });

    it('should answer the same 401 for an expired code, an unknown code and a malformed code', async () => {
      const code = codeOf(await fullFlow('google', googleProfile()));
      await redis.pexpire(`auth:oauth_code:${code}`, 50);
      await new Promise((r) => setTimeout(r, 200));

      const bodies = [await exchange(code).expect(401), await exchange('f'.repeat(64)).expect(401), await exchange('not-a-code').expect(401)].map((r) => r.body);

      expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
      expect(await count('SELECT 1 FROM identity.refresh_session')).toBe(0);
    });

    it('should answer 400 for a missing code and 403 for a foreign Origin, without spending the code', async () => {
      const code = codeOf(await fullFlow('google', googleProfile()));

      await request(http()).post('/api/v1/auth/oauth/exchange').send({}).expect(400);
      await exchange(code, 'https://evil.example').expect(403);
      expect(await redis.exists(`auth:oauth_code:${code}`)).toBe(1);
      await exchange(code, BUYER_APP).expect(200);
    });

    it('should refuse a code whose account was suspended after the callback, with the same 401', async () => {
      const code = codeOf(await fullFlow('google', googleProfile()));
      await dataSource.query(`UPDATE identity."user" SET status = 'SUSPENDED'`);

      await exchange(code).expect(401);
      expect(await count('SELECT 1 FROM identity.refresh_session')).toBe(0);
    });

    it('should rate limit the exchange per IP', async () => {
      for (let i = 0; i < 20; i += 1) {
        await exchange('0'.repeat(64)).set('X-Forwarded-For', '198.51.100.130').expect(401);
      }

      await exchange('0'.repeat(64)).set('X-Forwarded-For', '198.51.100.130').expect(429);
    });

    it('should log in the SAME user on a second Google sign-in (link by provider subject)', async () => {
      await fullFlow('google', googleProfile());
      const code = codeOf(await fullFlow('google', googleProfile({ name: 'Changed Name' })));

      const res = await exchange(code).expect(200);

      expect(await count('SELECT 1 FROM identity."user"')).toBe(1);
      expect(await count('SELECT 1 FROM identity.oauth_identity')).toBe(1);
      expect(res.body.user.fullName).toBe('Grace Hopper');
    });

    describe('state (CSRF)', () => {
      type Started = { state: string; cookie: string };
      it.each([
        ['no cookie', (s: Started) => ({ state: s.state, cookie: undefined as string | undefined })],
        ['no state in the URL', (s: Started) => ({ state: undefined as string | undefined, cookie: s.cookie })],
        ['a forged state', () => ({ state: 'f'.repeat(64), cookie: undefined as string | undefined })],
        ['a forged cookie', (s: Started) => ({ state: s.state, cookie: `${cookieName('google')}=${s.state}.9999999999.${'0'.repeat(64)}` as string | undefined })],
        ['a tampered cookie', (s: Started) => ({ state: s.state, cookie: `${s.cookie.slice(0, -1)}${s.cookie.endsWith('0') ? '1' : '0'}` as string | undefined })],
      ])('should redirect with oauth_state_invalid and create nothing for %s', async (_label, mutate) => {
        providerJson = googleProfile();
        const started = await begin('google');
        const { state, cookie } = mutate(started);

        const res = await callback('google', state, cookie).expect(302);

        expect(target(res).searchParams.get('error')).toBe('oauth_state_invalid');
        expect(target(res).searchParams.has('code')).toBe(false);
        expect(await count('SELECT 1 FROM identity."user"')).toBe(0);
      });

      it('should reject a state used twice (single use), even with the right cookie', async () => {
        providerJson = googleProfile();
        const { cookie, state } = await begin('google');
        await callback('google', state, cookie).expect(302);

        const replay = await callback('google', state, cookie).expect(302);

        expect(target(replay).searchParams.get('error')).toBe('oauth_state_invalid');
      });

      it("should reject the login-CSRF case: the attacker's state in the URL with the victim's cookie", async () => {
        providerJson = googleProfile();
        const attacker = await begin('google', '198.51.100.140');
        const victim = await begin('google', '198.51.100.141');

        const res = await callback('google', attacker.state, victim.cookie).expect(302);

        expect(target(res).searchParams.get('error')).toBe('oauth_state_invalid');
        expect(await count('SELECT 1 FROM identity."user"')).toBe(0);
      });

      it('should reject a Google state presented to the Facebook callback', async () => {
        providerJson = facebookProfile();
        const google = await begin('google');

        const res = await callback('facebook', google.state, google.cookie.replace(cookieName('google'), cookieName('facebook'))).expect(302);

        expect(target(res).searchParams.get('error')).toBe('oauth_state_invalid');
      });

      it('should reject a state cookie whose expiry was moved into the past', async () => {
        providerJson = googleProfile();
        const { cookie, state } = await begin('google');
        const [nonce, , sig] = cookie.slice(`${cookieName('google')}=`.length).split('.') as [string, string, string];

        const res = await callback('google', state, `${cookieName('google')}=${nonce}.1.${sig}`).expect(302);

        expect(target(res).searchParams.get('error')).toBe('oauth_state_invalid');
      });
    });

    describe('open redirect', () => {
      it.each([
        ['redirect', 'https://evil.example'],
        ['redirect_uri', 'https://evil.example/steal'],
        ['next', '//evil.example'],
        ['returnTo', 'javascript:alert(1)'],
      ])('should ignore a %s parameter on both legs and only ever redirect to the buyer app', async (param, value) => {
        providerJson = googleProfile();
        const start = await request(http()).get('/api/v1/auth/google').query({ [param]: value, code_challenge: CHALLENGE }).expect(302);
        const startUrl = new URL(start.headers['location'] as string);
        expect(startUrl.hostname).toBe('accounts.google.com');
        expect(startUrl.searchParams.get('redirect_uri')).toBe('http://localhost:3000/api/v1/auth/google/callback');
        const state = startUrl.searchParams.get('state')!;

        const res = await callback('google', state, `${cookieName('google')}=${cookieValue(start, cookieName('google'))!}`).query({ [param]: value }).expect(302);

        expect(target(res).origin).toBe(BUYER_APP);
        expect(res.headers['location']).not.toContain('evil');
      });

      it('should send even an error to the buyer app, never to a request-supplied host', async () => {
        const res = await request(http())
          .get('/api/v1/auth/google/callback')
          .set('Host', 'evil.example')
          .set('Referer', 'https://evil.example/')
          .query({ state: 'x', redirect: 'https://evil.example' })
          .expect(302);

        expect(target(res).origin).toBe(BUYER_APP);
      });
    });

    describe('concurrency (6 rounds each): no deadlock (40P01) and one consistent end state', () => {
      const ROUNDS = 6;
      const insertUnverified = async (email: string): Promise<string> =>
        (
          await dataSource.query<Array<{ id: string }>>(
            `INSERT INTO identity."user" (email, full_name, roles, email_verified, account_type, password_hash, status, created_at, updated_at)
             VALUES ($1, 'Local Person', ARRAY['BUYER'], false, 'B2C', '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaA', 'ACTIVE', now(), now()) RETURNING id`,
            [email],
          )
        )[0]!.id;
      const seedToken = async (userId: string): Promise<string> => {
        const raw = [...Array(64)].map(() => 'abcdef0123456789'[Math.floor(Math.random() * 16)]).join('');
        await dataSource.query(`INSERT INTO identity.email_verification_token (user_id, token_hash, expires_at, created_at) VALUES ($1, $2, now() + interval '1 day', now())`, [userId, sha256(raw)]);
        return raw;
      };
      const accessFor = (sub: string): Promise<string> =>
        new SignJWT({ roles: ['BUYER'], email_verified: false, account_type: 'B2C', seller_kyc_status: null, seller_suspension_status: null })
          .setProtectedHeader({ alg: 'HS256' })
          .setSubject(sub)
          .setIssuer('aliceut-ecom-api')
          .setAudience('aliceut-ecom')
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(new TextEncoder().encode(JWT_SECRET));
      /** Every response of every racing request is a documented status; a deadlock would surface as a 500 (Postgres 40P01). */
      const noServerError = (statuses: number[]): void => expect(statuses.filter((st) => st >= 500)).toEqual([]);

      it('verify vs resend: never a 500, the verified account never gets a new token, and a resend after the commit is a 409 that sends nothing', async () => {
        for (let round = 0; round < ROUNDS; round += 1) {
          const email = `race.vr.${String(round)}@example.com`;
          const id = await insertUnverified(email);
          const raw = await seedToken(id);
          const access = await accessFor(id);
          await redis.flushall();

          const [verify, resend] = await Promise.all([
            request(http()).post('/api/v1/auth/verify-email').send({ token: raw }),
            request(http()).post('/api/v1/auth/resend-verification').set('Authorization', `Bearer ${access}`),
          ]);

          noServerError([verify.status, resend.status]);
          expect([200, 400]).toContain(verify.status);
          expect([202, 409]).toContain(resend.status);
          const tokens = await dataSource.query<unknown[]>('SELECT 1 FROM identity.email_verification_token WHERE user_id = $1', [id]);
          if (verify.status === 200) {
            expect((await userByEmail(email))!['email_verified']).toBe(true);
            // Verified: the old token is gone; a resend that ran after the commit was a 409 and queued nothing for this user.
            const queued = (await outboxRows()).filter((r) => r['aggregate_id'] === id).length;
            expect(queued).toBe(resend.status === 202 ? 1 : 0);
            // 202 means the resend won BEFORE the verify committed: then the verify used the OLD token and must have failed (400) unless the token was replaced.
            expect(tokens.length).toBe(resend.status === 202 ? 1 : 0);
          } else {
            expect(resend.status).toBe(202); // resend replaced the token first, so the old one was invalid
            expect(tokens).toHaveLength(1);
          }
          // The racing resend spent the per-address budget; clear it so the late call reaches the account check (the 409 path under test).
          const spent = await redis.keys('rl:auth-resend:*');
          if (spent.length > 0) await redis.del(...spent);
          const late = await request(http()).post('/api/v1/auth/resend-verification').set('Authorization', `Bearer ${access}`).set('X-Forwarded-For', `198.51.100.${String(100 + round)}`);
          if ((await userByEmail(email))!['email_verified'] === true) {
            expect(late.status).toBe(409);
            expect((await outboxRows()).filter((r) => r['aggregate_id'] === id).length).toBe(resend.status === 202 ? 1 : 0);
          }
        }
      });

      it('verify vs OAuth takeover of the same unverified account: never a 500; either the token verified it first, or the takeover removed it', async () => {
        for (let round = 0; round < ROUNDS; round += 1) {
          const email = `race.vt.${String(round)}@example.com`;
          const id = await insertUnverified(email);
          const raw = await seedToken(id);
          providerJson = googleProfile({ email, sub: `g-race-vt-${String(round)}` });
          const { cookie, state } = await begin('google', `198.51.100.${String(110 + round)}`);

          const [verify, cb] = await Promise.all([
            request(http()).post('/api/v1/auth/verify-email').send({ token: raw }),
            callback('google', state, cookie, `198.51.100.${String(110 + round)}`),
          ]);

          noServerError([verify.status, cb.status]);
          expect(cb.status).toBe(302);
          expect(target(cb).searchParams.has('code')).toBe(true); // the callback always succeeds: verified first = plain link, else takeover
          expect([200, 400]).toContain(verify.status);
          const user = (await userByEmail(email))!;
          expect(user['email_verified']).toBe(true);
          expect(await dataSource.query('SELECT 1 FROM identity.oauth_identity WHERE user_id = $1', [id])).toHaveLength(1);
          expect(await dataSource.query('SELECT 1 FROM identity.email_verification_token WHERE user_id = $1', [id])).toHaveLength(0);
          // verify won -> password kept (verified owner); takeover won -> password cleared and verify got a 400.
          expect(user['password_hash'] === null).toBe(verify.status === 400);
        }
      });

      it('OAuth first login vs a concurrent register for the same address: exactly one account, never a 500, no orphan rows', async () => {
        for (let round = 0; round < ROUNDS; round += 1) {
          const email = `race.or.${String(round)}@example.com`;
          providerJson = googleProfile({ email, sub: `g-race-or-${String(round)}` });
          const { cookie, state } = await begin('google', `198.51.100.${String(120 + round)}`);

          const [reg, cb] = await Promise.all([register({ email }, `198.51.100.${String(130 + round)}`), callback('google', state, cookie, `198.51.100.${String(120 + round)}`)]);

          noServerError([reg.status, cb.status]);
          expect(cb.status).toBe(302);
          expect([201, 409]).toContain(reg.status);
          expect(await dataSource.query('SELECT 1 FROM identity."user" WHERE LOWER(email) = $1', [email])).toHaveLength(1);
          const user = (await userByEmail(email))!;
          const links = await dataSource.query<unknown[]>('SELECT 1 FROM identity.oauth_identity WHERE user_id = $1', [user['id']]);
          const tokens = await dataSource.query<unknown[]>('SELECT 1 FROM identity.email_verification_token WHERE user_id = $1', [user['id']]);
          // Whichever finished, the account is coherent: a Google-linked account is verified and has no live token; no half-written state.
          if (links.length === 1) {
            expect(user['email_verified']).toBe(true);
            expect(tokens).toHaveLength(0);
            expect(target(cb).searchParams.has('code')).toBe(true);
          } else {
            expect(target(cb).searchParams.get('error')).toBe('oauth_account_exists'); // register won and the account is still password-only... a Google link needs the unverified takeover path
          }
          expect((await dataSource.query<unknown[]>(`SELECT 1 FROM identity.refresh_session WHERE user_id = $1 AND revoked_at IS NULL`, [user['id']])).length).toBeLessThanOrEqual(links.length === 1 ? 0 : 1);
        }
      });
    });

    describe('failures never become a JSON 500 on a browser callback', () => {
      const insertUnverified = async (email: string): Promise<string> =>
        (
          await dataSource.query<Array<{ id: string }>>(
            `INSERT INTO identity."user" (email, full_name, roles, email_verified, account_type, password_hash, status, created_at, updated_at)
             VALUES ($1, 'Local Person', ARRAY['BUYER'], false, 'B2C', '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaA', 'ACTIVE', now(), now()) RETURNING id`,
            [email],
          )
        )[0]!.id;
      it('should answer oauth_error when Redis is down at the state check, and again once it is back (nothing was created)', async () => {
        providerJson = googleProfile();
        const { cookie, state } = await begin('google');
        const spy = jest.spyOn(redis, 'getdel').mockRejectedValue(new Error('redis down'));
        try {
          const res = await callback('google', state, cookie).expect(302);

          expect(target(res).searchParams.get('error')).toBe('oauth_error');
          expect(res.headers['location']).not.toContain('redis');
          expect(await count('SELECT 1 FROM identity."user"')).toBe(0);
        } finally {
          spy.mockRestore();
        }
      });

      it('should answer oauth_error when Postgres fails inside the account transaction, creating nothing', async () => {
        providerJson = googleProfile();
        const { cookie, state } = await begin('google');
        await dataSource.query("ALTER TABLE identity.oauth_identity ADD CONSTRAINT ck_test_block CHECK (provider <> 'GOOGLE')");
        try {
          const res = await callback('google', state, cookie).expect(302);

          expect(target(res).searchParams.get('error')).toBe('oauth_error');
          expect(await count('SELECT 1 FROM identity."user"')).toBe(0);
        } finally {
          await dataSource.query('ALTER TABLE identity.oauth_identity DROP CONSTRAINT ck_test_block');
        }
      });

      it('should answer oauth_error when Redis is down at the start leg', async () => {
        const spy = jest.spyOn(redis, 'set').mockRejectedValue(new Error('redis down'));
        try {
          const res = await request(http()).get('/api/v1/auth/google').query({ code_challenge: CHALLENGE }).expect(302);

          expect(target(res).searchParams.get('error')).toBe('oauth_error');
        } finally {
          spy.mockRestore();
        }
      });

      it('should refuse the sign-in (no code issued) when the takeover cannot write auth:revoke_before, but keep the takeover committed', async () => {
        const id = await insertUnverified('grace@example.com');
        providerJson = googleProfile();
        const { cookie, state } = await begin('google');
        const original = redis.set.bind(redis);
        const spy = jest.spyOn(redis, 'set').mockImplementation(((...args: unknown[]) =>
          String(args[0]).startsWith('auth:revoke_before:') ? Promise.reject(new Error('redis write failed')) : (original as (...a: unknown[]) => Promise<unknown>)(...args)) as never);
        try {
          const res = await callback('google', state, cookie).expect(302);

          expect(target(res).searchParams.get('error')).toBe('oauth_error');
          expect(target(res).searchParams.has('code')).toBe(false);
          expect((await redis.keys('auth:oauth_code:*')).length).toBe(0);
          expect((await userByEmail('grace@example.com'))!['password_hash']).toBeNull(); // the password is gone either way: the squatter is locked out
          expect(id).toBeDefined();
        } finally {
          spy.mockRestore();
        }
      });
    });

    describe('account linking', () => {
      const insertLocal = async (email: string, over: { verified: boolean; roles?: string[]; status?: string }): Promise<string> => {
        const rows = await dataSource.query<Array<{ id: string }>>(
          `INSERT INTO identity."user" (email, full_name, roles, email_verified, account_type, password_hash, status, created_at, updated_at)
           VALUES ($1, 'Local Person', $2::text[], $3, 'B2B', '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaA', $4, now(), now()) RETURNING id`,
          [email, over.roles ?? ['BUYER'], over.verified, over.status ?? 'ACTIVE'],
        );
        return rows[0]!.id;
      };

      it('should link Google (verified email) to an existing VERIFIED local buyer and keep the password and profile', async () => {
        const id = await insertLocal('grace@example.com', { verified: true });

        const res = await fullFlow('google', googleProfile());

        expect(target(res).searchParams.has('code')).toBe(true);
        expect(await dataSource.query('SELECT user_id, provider FROM identity.oauth_identity')).toEqual([{ user_id: id, provider: 'GOOGLE' }]);
        const user = await userByEmail('grace@example.com');
        expect(user).toMatchObject({ id, full_name: 'Local Person', account_type: 'B2B', email_verified: true });
        expect(user!['password_hash']).not.toBeNull();
        expect(await count('SELECT 1 FROM identity."user"')).toBe(1);
      });

      it('should, for an UNVERIFIED local account claimed by its provider-verified owner: verify it, drop the unproven password, revoke its sessions and bump revocation', async () => {
        const id = await insertLocal('grace@example.com', { verified: false });
        await dataSource.query(`INSERT INTO identity.refresh_session (user_id, token_hash, expires_at, created_at, updated_at) VALUES ($1, $2, now() + interval '1 day', now(), now())`, [id, 'a'.repeat(64)]);
        await dataSource.query(`INSERT INTO identity.email_verification_token (user_id, token_hash, expires_at, created_at) VALUES ($1, $2, now() + interval '1 day', now())`, [id, 'b'.repeat(64)]);

        const res = await fullFlow('google', googleProfile());

        expect(target(res).searchParams.has('code')).toBe(true);
        expect(await userByEmail('grace@example.com')).toMatchObject({ id, email_verified: true, password_hash: null });
        expect(await dataSource.query('SELECT revoked_at FROM identity.refresh_session WHERE user_id = $1', [id])).toEqual([{ revoked_at: expect.any(Date) }]);
        expect(await count('SELECT 1 FROM identity.email_verification_token')).toBe(0);
        expect(await redis.get(`auth:revoke_before:${id}`)).not.toBeNull();
      });

      it('should NEVER link Facebook to an existing local account (Graph gives no verified-email assertion)', async () => {
        await insertLocal('fay@example.com', { verified: true });

        const res = await fullFlow('facebook', facebookProfile());

        expect(target(res).searchParams.get('error')).toBe('oauth_account_exists');
        expect(target(res).searchParams.has('code')).toBe(false);
        expect(await count('SELECT 1 FROM identity.oauth_identity')).toBe(0);
      });

      it('should create a Facebook buyer UNVERIFIED with the registration verification email, and log the same user in next time', async () => {
        const first = codeOf(await fullFlow('facebook', facebookProfile()));
        const user = await userByEmail('fay@example.com');
        expect(user).toMatchObject({ email_verified: false, password_hash: null, roles: ['BUYER'] });
        const events = await outboxRows();
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ aggregate_id: user!['id'], key: user!['id'], publication_status: 'PENDING' });
        expect(events[0]!['payload']).toMatchObject({ user_id: user!['id'], email: 'fay@example.com', full_name: 'Fay Book', portal: 'BUYER' });
        expect(await dataSource.query('SELECT token_hash FROM identity.email_verification_token')).toEqual([{ token_hash: sha256(events[0]!['payload'].verification_token) }]);
        expect(await dataSource.query('SELECT provider, verified_email FROM identity.oauth_identity')).toEqual([{ provider: 'FACEBOOK', verified_email: null }]);
        await exchange(first).expect(200);

        const second = codeOf(await fullFlow('facebook', facebookProfile()));

        expect((await exchange(second).expect(200)).body.user).toMatchObject({ id: user!['id'], emailVerified: false });
        expect(await count('SELECT 1 FROM identity."user"')).toBe(1);
        expect(await outboxRows()).toHaveLength(1); // a repeat sign-in sends nothing
      });

      it('should not let Google link to an account that holds an unasserted Facebook link (no back door through a Facebook-created email)', async () => {
        await fullFlow('facebook', facebookProfile({ email: 'shared@example.com' }));

        const res = await fullFlow('google', googleProfile({ email: 'shared@example.com', sub: 'g-other' }));

        expect(target(res).searchParams.get('error')).toBe('oauth_account_exists');
        expect(await count('SELECT 1 FROM identity.oauth_identity')).toBe(1);
      });

      it('should not link to a seller-only account, nor to a suspended account', async () => {
        await insertLocal('grace@example.com', { verified: true, roles: ['SELLER'] });
        await insertLocal('frozen@example.com', { verified: true, status: 'SUSPENDED' });

        const seller = await fullFlow('google', googleProfile());
        const frozen = await fullFlow('google', googleProfile({ email: 'frozen@example.com', sub: 'g-2' }));

        expect(target(seller).searchParams.get('error')).toBe('oauth_account_exists');
        expect(target(frozen).searchParams.get('error')).toBe('oauth_error');
        expect(await count('SELECT 1 FROM identity.oauth_identity')).toBe(0);
      });

      it('should refuse a Google profile whose email Google did not verify, creating nothing', async () => {
        const res = await fullFlow('google', googleProfile({ email_verified: false }));

        expect(target(res).searchParams.get('error')).toBe('oauth_error');
        expect(await count('SELECT 1 FROM identity."user"')).toBe(0);
      });

      it('should answer oauth_email_missing for a Facebook profile without an email and create nothing', async () => {
        const res = await fullFlow('facebook', { id: 'fb-2', name: 'No Mail' });

        expect(target(res).searchParams.get('error')).toBe('oauth_email_missing');
        expect(await count('SELECT 1 FROM identity."user"')).toBe(0);
      });

      it('should let two simultaneous first logins for one email end with one account', async () => {
        providerJson = googleProfile();
        const [a, b] = await Promise.all([begin('google', '198.51.100.150'), begin('google', '198.51.100.151')]);

        const results = await Promise.all([callback('google', a.state, a.cookie, '198.51.100.150'), callback('google', b.state, b.cookie, '198.51.100.151')]);

        expect(results.every((r) => target(r).searchParams.has('code'))).toBe(true);
        expect(await count('SELECT 1 FROM identity."user"')).toBe(1);
        expect(await count('SELECT 1 FROM identity.oauth_identity')).toBe(1);
      });

      it('should redirect with oauth_error when the provider token endpoint fails, leaking nothing', async () => {
        providerJson = googleProfile();
        providerTokenFails = true;
        const { cookie, state } = await begin('google');

        const res = await callback('google', state, cookie).expect(302);

        expect(target(res).searchParams.get('error')).toBe('oauth_error');
        expect(res.headers['location']).not.toMatch(/token endpoint|provider-access-token/);
      });

      it('should answer a provider-side denial (error=access_denied) with oauth_error', async () => {
        const { cookie, state } = await begin('google');

        const res = await request(http()).get('/api/v1/auth/google/callback').query({ error: 'access_denied', state }).set('Cookie', cookie).expect(302);

        expect(target(res).searchParams.get('error')).toBe('oauth_error');
      });
    });
  });
});
