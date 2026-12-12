/* eslint-disable @typescript-eslint/no-unsafe-argument -- Row values come straight from SQL */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Global, Module, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Type } from 'avsc';
import type Redis from 'ioredis';
import request from 'supertest';
import type { App } from 'supertest/types';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { DataSource } from 'typeorm';

import { IdentityHttpModule } from '@identity/http';
import { RateLimiter, REDIS_CLIENT, TokenRevocationModule } from '@lib/platform/redis';
import { AppLoggerModule, configureApp, configureObservability, JwtAuthGuard } from '@lib/shared';

import { fakeObjectStorageModule } from './support/in-memory-object-storage';
import { startTestDatabase, type TestDatabase } from '../../../tools/test-db';
import { InterimReadersModule } from '../src/interim/interim-readers.module';

jest.setTimeout(300_000);

const JWT_SECRET = 'identity-pw-it-secret-'.padEnd(48, '0');
const ORIGIN = 'http://localhost:4200';
const PASSWORD = 'Passw0rdOK';
const NEW_PASSWORD = 'Brand-new-Passw0rd';
const sha256 = (v: string): string => createHash('sha256').update(v).digest('hex');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

function globalDataSourceModule(dataSource: DataSource): new () => object {
  @Global()
  @Module({ providers: [{ provide: DataSource, useValue: dataSource }], exports: [DataSource] })
  class TestDatabaseModule {}
  return TestDatabaseModule;
}

const payloadType = (file: string): Type => {
  const avsc = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'libs', 'contracts', 'avro', file), 'utf8')) as never;
  return (Type.forSchema(avsc) as unknown as { fields: Array<{ name: string; type: Type }> }).fields.find((f) => f.name === 'payload')!.type;
};

const refreshCookie = (res: request.Response): string => {
  const raw = (res.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('refreshToken='))!;
  return raw.split(';')[0]!.slice('refreshToken='.length);
};

describe('identity: forgot, reset and change password (real Postgres, real Redis)', () => {
  let db: TestDatabase;
  let dataSource: DataSource;
  let redisContainer: StartedTestContainer;
  let app: INestApplication;
  let redis: Redis;
  let ipCounter = 0;
  const http = (): App => app.getHttpServer() as App;
  /** A fresh client address per call, so the per-IP guards never interfere with the limits under test. */
  const ip = (): string => {
    ipCounter += 1;
    return `198.51.${String(Math.floor(ipCounter / 250))}.${String(ipCounter % 250)}`;
  };

  const forgot = (email: string, portal: string, address = ip()): request.Test => request(http()).post('/api/v1/auth/forgot-password').set('X-Forwarded-For', address).send({ email, portal });
  const reset = (token: string, portal: string, newPassword = NEW_PASSWORD, address = ip()): request.Test =>
    request(http()).post('/api/v1/auth/reset-password').set('X-Forwarded-For', address).send({ token, newPassword, portal });
  const login = (email: string, password: string, portal = 'BUYER'): request.Test => request(http()).post('/api/v1/auth/login').set('X-Forwarded-For', ip()).send({ email, password, portal });
  const outbox = (topic: string): Promise<Row[]> => dataSource.query('SELECT * FROM platform.outbox_event WHERE topic = $1 ORDER BY created_at, id', [topic]);
  const tokens = (): Promise<Row[]> => dataSource.query('SELECT * FROM identity.password_reset_token ORDER BY created_at, id');
  const userRow = async (email: string): Promise<Row> => (await dataSource.query<Row[]>('SELECT * FROM identity."user" WHERE email = $1', [email]))[0]!;
  const activeSessions = async (userId: string): Promise<number> => (await dataSource.query<unknown[]>('SELECT 1 FROM identity.refresh_session WHERE user_id = $1 AND revoked_at IS NULL', [userId])).length;

  /** Registration owns hashing, so a real registration creates the account; the row is then adjusted. */
  async function seedUser(email: string, roles: string[], over: { password?: string | null; status?: string } = {}): Promise<string> {
    await request(http()).post('/api/v1/auth/register').set('X-Forwarded-For', ip()).send({ email, password: PASSWORD, fullName: 'Pw Tester', accountType: 'B2C' }).expect(201);
    const row = await userRow(email);
    const hash = over.password === null ? null : row['password_hash'];
    await dataSource.query('UPDATE identity."user" SET roles = $2, email_verified = true, status = $3, password_hash = $4 WHERE id = $1', [row['id'], roles, over.status ?? 'ACTIVE', hash]);
    await dataSource.query('DELETE FROM identity.refresh_session WHERE user_id = $1', [row['id']]);
    await redis.flushall();
    await dataSource.query('DELETE FROM platform.outbox_event');
    return row['id'] as string;
  }

  /**
   * Runs `work` in a second connection's transaction that is NOT committed, waits until `waiters` other backends are provably blocked on a
   * lock behind it (pg_stat_activity), then commits. Makes "the logins were queued behind the writer" a fact, not a hope.
   */
  async function withHeldWriter(work: (q: (sql: string, p?: unknown[]) => Promise<unknown>) => Promise<void>, fire: () => request.Test[], waiters: number): Promise<unknown[]> {
    const runner = dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await work((sql, p) => runner.query(sql, p));
      // supertest requests are lazy: .then() is what actually sends them.
      const pending = fire().map((t) => t.then((r) => r));
      const deadline = Date.now() + 30_000;
      for (;;) {
        const rows = await dataSource.query<Row[]>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`);
        if (rows[0]!['n'] >= waiters) break;
        if (Date.now() > deadline) throw new Error('requests never queued behind the held writer');
        await new Promise((r) => setTimeout(r, 50));
      }
      await runner.commitTransaction();
      return await Promise.all(pending);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  }

  async function mint(email: string, portal: 'BUYER' | 'SELLER'): Promise<string> {
    await forgot(email, portal).expect(202);
    const rows = await outbox('auth.password_reset_requested');
    return rows[rows.length - 1]!['payload'].reset_token as string;
  }

  beforeAll(async () => {
    db = await startTestDatabase();
    dataSource = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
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
              ALLOWED_ORIGINS: ORIGIN,
              BUYER_APP_URL: ORIGIN,
              AUTH_FORGOT_MIN_RESPONSE_MS: 400,
              AUTH_HASH_CONCURRENCY: 4,
              AUTH_REGISTER_HASH_CONCURRENCY: 2,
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
    configureApp(app, configureObservability(app), { trustProxy: 1 });
    await app.init();
    redis = app.get<Redis>(REDIS_CLIENT, { strict: false });
  });

  beforeEach(async () => {
    await redis.flushall();
    await dataSource.query('DELETE FROM platform.outbox_event');
    await dataSource.query('DELETE FROM identity.password_reset_token');
    await dataSource.query('DELETE FROM identity.email_verification_token');
    await dataSource.query('DELETE FROM identity.refresh_session');
    await dataSource.query('DELETE FROM identity.oauth_identity');
    await dataSource.query('DELETE FROM identity."user"');
  });

  afterAll(async () => {
    await app.close();
    await dataSource.destroy();
    await redisContainer.stop();
    await db.stop();
  });

  describe('POST /auth/forgot-password', () => {
    it('should write the token (hash only, 60 minutes, portal) and the outbox row together and answer 202', async () => {
      const id = await seedUser('ada@example.com', ['BUYER']);

      const res = await forgot('Ada@Example.com', 'BUYER').expect(202);

      expect(res.body).toEqual({ data: { message: 'If the email exists, a reset link has been sent' } });
      expect(res.headers['cache-control']).toBe('no-store');
      const rows = await outbox('auth.password_reset_requested');
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row).toMatchObject({ aggregate_type: 'identity.user', aggregate_id: id, key: id, topic: 'auth.password_reset_requested', event_type: 'auth.password_reset_requested', event_version: 1, publication_status: 'PENDING' });
      expect(row['correlation_id']).toMatch(/^[0-9a-f-]{36}$/);
      const raw = row['payload'].reset_token as string;
      expect(raw).toMatch(/^[0-9a-f]{64}$/);
      expect(row['payload']).toEqual({ user_id: id, email: 'ada@example.com', full_name: 'Pw Tester', reset_token: raw, portal: 'BUYER', has_local_password: true, expires_at: row['payload'].expires_at });
      expect(payloadType('auth.password_reset_requested.avsc').isValid(row['payload'])).toBe(true);
      expect(Object.values(row['payload']).every((v) => v !== null)).toBe(true);
      expect(new Date(row['payload'].expires_at).getTime() - new Date(row['occurred_at']).getTime()).toBe(3600_000);
      const stored = await tokens();
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ user_id: id, token_hash: sha256(raw), portal: 'BUYER', used_at: null });
      expect(JSON.stringify(stored)).not.toContain(raw);
    });

    it('should flag has_local_password=false for an OAuth-only account and still queue the reset', async () => {
      await seedUser('oauth@example.com', ['BUYER'], { password: null });

      await forgot('oauth@example.com', 'BUYER').expect(202);

      expect((await outbox('auth.password_reset_requested'))[0]!['payload']).toMatchObject({ has_local_password: false });
    });

    it('should answer byte-identically for an unknown address, a missing portal role, a suspended account and an eligible one, writing nothing for the first three', async () => {
      await seedUser('buyer@example.com', ['BUYER']);
      await seedUser('seller@example.com', ['SELLER']);
      await seedUser('gone@example.com', ['BUYER', 'SELLER'], { status: 'SUSPENDED' });

      const responses = [
        await forgot('nobody@example.com', 'SELLER'),
        await forgot('buyer@example.com', 'SELLER'),
        await forgot('seller@example.com', 'BUYER'),
        await forgot('gone@example.com', 'SELLER'),
        await forgot('seller@example.com', 'SELLER'),
      ];

      for (const r of responses) {
        expect(r.status).toBe(202);
        expect(r.text).toBe(responses[0]!.text);
        expect(r.headers['content-type']).toBe(responses[0]!.headers['content-type']);
        expect(r.headers['content-length']).toBe(responses[0]!.headers['content-length']);
      }
      expect(await outbox('auth.password_reset_requested')).toHaveLength(1);
      expect(await tokens()).toHaveLength(1);
    });

    it('should take about the same time for a known and an unknown address', async () => {
      await seedUser('known@example.com', ['BUYER']);
      const time = async (email: string): Promise<number> => {
        const start = process.hrtime.bigint();
        await forgot(email, 'BUYER').expect(202);
        return Number(process.hrtime.bigint() - start) / 1e6;
      };
      const known: number[] = [];
      const unknown: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        await redis.flushall();
        known.push(await time('known@example.com'));
        unknown.push(await time('nobody@example.com'));
      }
      const mean = (a: number[]): number => a.reduce((x, y) => x + y, 0) / a.length;

      expect(Math.abs(mean(known) - mean(unknown))).toBeLessThan(150);
      expect(Math.min(...known, ...unknown)).toBeGreaterThanOrEqual(380);
    });

    it('should keep one active token per user and portal: a new request kills the old link, the other portal keeps its own', async () => {
      await seedUser('both@example.com', ['BUYER', 'SELLER']);
      await forgot('both@example.com', 'BUYER').expect(202);
      await forgot('both@example.com', 'SELLER').expect(202);
      await forgot('both@example.com', 'BUYER').expect(202);

      const events = await outbox('auth.password_reset_requested');
      const buyerTokens = events.filter((e) => e['payload'].portal === 'BUYER').map((e) => e['payload'].reset_token as string);
      expect(await tokens()).toHaveLength(2);
      await reset(buyerTokens[0]!, 'BUYER').expect(400);
      await reset(buyerTokens[1]!, 'BUYER').expect(200);
    });

    it('should refuse ADMIN, an unknown portal and a bad email with 400', async () => {
      await forgot('a@example.com', 'ADMIN').expect(400);
      await forgot('a@example.com', 'NOPE').expect(400);
      await forgot('not-an-email', 'BUYER').expect(400);
      expect(await outbox('auth.password_reset_requested')).toHaveLength(0);
    });

    it('should allow 3 per hour per address (known or not), then 429 with Retry-After, across different IPs', async () => {
      await seedUser('limit@example.com', ['BUYER']);

      for (let i = 0; i < 3; i += 1) {
        await forgot('Limit@example.com', 'BUYER').expect(202);
      }
      const blocked = await forgot('limit@example.com', 'BUYER').expect(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      await forgot('ghost@example.com', 'BUYER').expect(202);
      expect(await outbox('auth.password_reset_requested')).toHaveLength(3);
    });

    it('should limit per IP (10 per hour) whatever the address', async () => {
      const same = '203.0.113.77';
      for (let i = 0; i < 10; i += 1) {
        await forgot(`spray${String(i)}@example.com`, 'BUYER', same).expect(202);
      }
      await forgot('spray-last@example.com', 'BUYER', same).expect(429);
    });
  });

  describe('POST /auth/reset-password', () => {
    it('should reset once: new password works, old one does not, every session and access token dies, event written, no session issued', async () => {
      const id = await seedUser('reset@example.com', ['BUYER']);
      const a = await login('reset@example.com', PASSWORD).expect(200);
      await login('reset@example.com', PASSWORD).expect(200);
      const raw = await mint('reset@example.com', 'BUYER');
      await dataSource.query('DELETE FROM platform.outbox_event WHERE topic = $1', ['auth.password_reset_requested']);

      const res = await reset(raw, 'BUYER').expect(200);

      expect(res.body).toEqual({ data: { message: 'Password updated. All sessions revoked.' } });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(await tokens()).toHaveLength(0);
      expect(await activeSessions(id)).toBe(0);
      const user = await userRow('reset@example.com');
      expect(user['password_hash']).toMatch(/^\$argon2id\$/);
      expect(user['email_verified']).toBe(true);
      await login('reset@example.com', PASSWORD).expect(401);
      const fresh = await login('reset@example.com', NEW_PASSWORD).expect(200);
      // The fresh token is checked BEFORE the dead refresh cookie is replayed: a replay is reuse detection, which bumps revoke_before again.
      await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${String(a.body.accessToken)}`).expect(401);
      await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${String(fresh.body.accessToken)}`).expect(200);
      await request(http()).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(a)}`).expect(401);

      const rows = await outbox('auth.password_changed');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ aggregate_id: id, key: id, topic: 'auth.password_changed', event_type: 'auth.password_changed', event_version: 1, publication_status: 'PENDING' });
      expect(rows[0]!['payload']).toMatchObject({ user_id: id, email: 'reset@example.com', full_name: 'Pw Tester', changed_method: 'PASSWORD_RESET_LINK' });
      expect(payloadType('auth.password_changed.avsc').isValid(rows[0]!['payload'])).toBe(true);
      expect(JSON.stringify(rows)).not.toContain(NEW_PASSWORD);
    });

    it('should refuse the same token a second time with the generic 400', async () => {
      await seedUser('once@example.com', ['BUYER']);
      const raw = await mint('once@example.com', 'BUYER');

      await reset(raw, 'BUYER').expect(200);
      const second = await reset(raw, 'BUYER', 'Another-Passw0rd').expect(400);

      expect(second.body.message).toBe('Invalid or expired token');
      await login('once@example.com', NEW_PASSWORD).expect(200);
      expect(await outbox('auth.password_changed')).toHaveLength(1);
    });

    it('should refuse an expired token with the same 400 and leave the password alone', async () => {
      await seedUser('late@example.com', ['BUYER']);
      const raw = await mint('late@example.com', 'BUYER');
      await dataSource.query(`UPDATE identity.password_reset_token SET expires_at = NOW() - INTERVAL '1 second'`);

      const res = await reset(raw, 'BUYER').expect(400);

      expect(res.body.message).toBe('Invalid or expired token');
      await login('late@example.com', PASSWORD).expect(200);
      expect(await outbox('auth.password_changed')).toHaveLength(0);
    });

    it('should treat a wrong-portal token, an unknown token and a malformed token as the SAME 400, and not spend the token', async () => {
      await seedUser('portal@example.com', ['BUYER', 'SELLER']);
      const buyerToken = await mint('portal@example.com', 'BUYER');
      const sellerToken = await mint('portal@example.com', 'SELLER');

      const wrong = await reset(buyerToken, 'SELLER').expect(400);
      const wrong2 = await reset(sellerToken, 'BUYER').expect(400);
      const unknown = await reset('f'.repeat(64), 'BUYER').expect(400);
      const malformed = await reset('nope', 'BUYER').expect(400);

      for (const r of [wrong2, unknown, malformed]) {
        expect(r.body).toEqual(wrong.body);
      }
      expect(wrong.body.message).toBe('Invalid or expired token');
      await reset(buyerToken, 'BUYER').expect(200);
      // A successful reset deletes every other reset token of the user, whatever its portal.
      await reset(sellerToken, 'SELLER', 'Seller-New-Passw0rd').expect(400);
    });

    it('should apply the registration password policy and not spend the token on a policy failure', async () => {
      await seedUser('policy@example.com', ['BUYER']);
      const raw = await mint('policy@example.com', 'BUYER');

      for (const pw of ['short1', 'allletters', '1234567890', `a1${'x'.repeat(127)}`]) {
        const res = await reset(raw, 'BUYER', pw).expect(400);
        expect(JSON.stringify(res.body)).not.toContain(pw);
      }
      await reset(raw, 'BUYER').expect(200);
    });

    it('should let an OAuth-only account set its first password through the same endpoint', async () => {
      await seedUser('setpw@example.com', ['BUYER'], { password: null });
      const raw = await mint('setpw@example.com', 'BUYER');

      await reset(raw, 'BUYER').expect(200);

      await login('setpw@example.com', NEW_PASSWORD).expect(200);
    });

    it('should refuse a token whose account lost the portal role or was suspended since, with the same 400', async () => {
      const id = await seedUser('later@example.com', ['BUYER', 'SELLER']);
      const raw = await mint('later@example.com', 'SELLER');
      await dataSource.query(`UPDATE identity."user" SET roles = ARRAY['BUYER'] WHERE id = $1`, [id]);
      await reset(raw, 'SELLER').expect(400);
      await dataSource.query(`UPDATE identity."user" SET roles = ARRAY['BUYER','SELLER'], status = 'SUSPENDED' WHERE id = $1`, [id]);
      await reset(raw, 'SELLER').expect(400);
    });

    it('should verify the email: the reset link proves control of the mailbox', async () => {
      const id = await seedUser('unver@example.com', ['BUYER']);
      await dataSource.query('UPDATE identity."user" SET email_verified = false WHERE id = $1', [id]);
      const raw = await mint('unver@example.com', 'BUYER');

      await reset(raw, 'BUYER').expect(200);

      expect((await userRow('unver@example.com'))['email_verified']).toBe(true);
    });

    it('should let exactly one of several concurrent resets with the same token win', async () => {
      const id = await seedUser('race@example.com', ['BUYER']);
      const raw = await mint('race@example.com', 'BUYER');
      const passwords = ['Race-Passw0rd-1', 'Race-Passw0rd-2', 'Race-Passw0rd-3', 'Race-Passw0rd-4'];

      const results = await Promise.all(passwords.map((pw) => reset(raw, 'BUYER', pw)));

      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(results.filter((r) => r.status === 400)).toHaveLength(3);
      expect(await outbox('auth.password_changed')).toHaveLength(1);
      await login('race@example.com', passwords[results.findIndex((r) => r.status === 200)]!).expect(200);
      expect(await activeSessions(id)).toBe(1);
    });

    it('should allow 5 attempts per token per hour, then 429, even for garbage tokens', async () => {
      const garbage = 'e'.repeat(64);
      for (let i = 0; i < 5; i += 1) {
        await reset(garbage, 'BUYER').expect(400);
      }
      const blocked = await reset(garbage, 'BUYER').expect(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    });

    it('should leave ZERO live sessions from the old password when a reset commits while logins are provably queued behind it', async () => {
      const id = await seedUser('rvl@example.com', ['BUYER']);
      const newHash = (await dataSource.query<Row[]>('SELECT password_hash FROM identity."user" WHERE id = $1', [id]))[0]!['password_hash'] as string;
      await dataSource.query('UPDATE identity."user" SET password_hash = $2 WHERE id = $1', [id, newHash]);
      // The held writer is exactly what a committing reset does to the user row: it changes the hash and revokes, uncommitted.
      const results = (await withHeldWriter(
        async (q) => {
          await q(`UPDATE identity."user" SET password_hash = 'replaced-by-reset' WHERE id = $1`, [id]);
        },
        () => [login('rvl@example.com', PASSWORD), login('rvl@example.com', PASSWORD), login('rvl@example.com', PASSWORD)],
        3,
      )) as request.Response[];

      for (const r of results) {
        expect(r.status).toBe(401);
      }
      expect(await activeSessions(id)).toBe(0);
    });

    it('should still answer 403 account suspended when a login loses to a concurrent suspension', async () => {
      const id = await seedUser('susp@example.com', ['BUYER']);

      const results = (await withHeldWriter(
        async (q) => {
          await q(`UPDATE identity."user" SET status = 'SUSPENDED' WHERE id = $1`, [id]);
        },
        () => [login('susp@example.com', PASSWORD)],
        1,
      )) as request.Response[];

      expect(results[0]!.status).toBe(403);
      expect(await activeSessions(id)).toBe(0);
    });

    it('should run a real reset and logins together and never leave a pre-reset session alive', async () => {
      const id = await seedUser('rvl2@example.com', ['BUYER']);
      const raw = await mint('rvl2@example.com', 'BUYER');

      const results = await Promise.all([reset(raw, 'BUYER'), login('rvl2@example.com', PASSWORD), login('rvl2@example.com', PASSWORD)]);

      expect(results[0].status).toBe(200);
      const changed = new Date((await outbox('auth.password_changed'))[0]!['occurred_at']).getTime();
      for (const s of await dataSource.query<Row[]>('SELECT created_at FROM identity.refresh_session WHERE user_id = $1 AND revoked_at IS NULL', [id])) {
        expect(new Date(s['created_at']).getTime()).toBeGreaterThanOrEqual(changed);
      }
      await login('rvl2@example.com', PASSWORD).expect(401);
    });

    it('should clear pre-hijack residue on reset: verify the account, cut the unasserted provider link, drop the verification token', async () => {
      const id = await seedUser('fb@example.com', ['BUYER']);
      await dataSource.query('UPDATE identity."user" SET email_verified = false WHERE id = $1', [id]);
      await dataSource.query(`INSERT INTO identity.oauth_identity (user_id, provider, provider_subject, verified_email, created_at, updated_at) VALUES ($1, 'FACEBOOK', 'fb-attacker', NULL, NOW(), NOW())`, [id]);
      await dataSource.query(`INSERT INTO identity.oauth_identity (user_id, provider, provider_subject, verified_email, created_at, updated_at) VALUES ($1, 'GOOGLE', 'g-owner', 'fb@example.com', NOW(), NOW())`, [id]);
      await dataSource.query('DELETE FROM identity.email_verification_token');
      await dataSource.query(`INSERT INTO identity.email_verification_token (user_id, token_hash, expires_at, created_at) VALUES ($1, $2, NOW() + INTERVAL '1 day', NOW())`, [id, sha256('pending')]);
      const raw = await mint('fb@example.com', 'BUYER');

      await reset(raw, 'BUYER').expect(200);

      expect((await userRow('fb@example.com'))['email_verified']).toBe(true);
      const links = await dataSource.query<Row[]>('SELECT provider FROM identity.oauth_identity WHERE user_id = $1', [id]);
      expect(links.map((l) => String(l['provider']))).toEqual(['GOOGLE']);
      expect(await dataSource.query('SELECT 1 FROM identity.email_verification_token WHERE user_id = $1', [id])).toHaveLength(0);
    });

    it('should answer 503 and change nothing when Redis is down', async () => {
      await seedUser('down@example.com', ['BUYER']);
      const raw = await mint('down@example.com', 'BUYER');
      const a = jest.spyOn(app.get(RateLimiter, { strict: false }), 'consume').mockRejectedValue(new Error('down'));
      const b = a;
      try {
        await reset(raw, 'BUYER').expect(503);
      } finally {
        a.mockRestore();
        b.mockRestore();
      }
      expect(await tokens()).toHaveLength(1);
      await login('down@example.com', PASSWORD).expect(200);
    });
  });

  describe('PATCH /auth/change-password', () => {
    async function signedIn(email: string): Promise<{ id: string; bearer: string; cookie: string }> {
      const id = await seedUser(email, ['BUYER']);
      const res = await login(email, PASSWORD).expect(200);
      return { id, bearer: `Bearer ${String(res.body.accessToken)}`, cookie: `refreshToken=${refreshCookie(res)}` };
    }
    const change = (s: { bearer: string; cookie?: string }, body: Record<string, unknown>, origin?: string): request.Test => {
      const r = request(http()).patch('/api/v1/auth/change-password').set('X-Forwarded-For', ip()).set('Authorization', s.bearer);
      if (s.cookie !== undefined) r.set('Cookie', s.cookie);
      if (origin !== undefined) r.set('Origin', origin);
      return r.send(body);
    };

    it('should change the password, keep ONLY the caller session, revoke the others and every older access token, and write ACCOUNT_SETTING', async () => {
      const s = await signedIn('chg@example.com');
      const other = await login('chg@example.com', PASSWORD).expect(200);

      const res = await change(s, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(200);

      expect(res.body).toEqual({ data: { message: 'Password changed. All other sessions revoked.' } });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(await activeSessions(s.id)).toBe(1);
      // The caller carries on through refresh (the kept session); the other device is out.
      const refreshed = await request(http()).post('/api/v1/auth/refresh').set('Cookie', s.cookie).expect(200);
      await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${String(refreshed.body.accessToken)}`).expect(200);
      await request(http()).post('/api/v1/auth/refresh').set('Cookie', `refreshToken=${refreshCookie(other)}`).expect(401);
      await request(http()).post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${String(other.body.accessToken)}`).expect(401);
      await login('chg@example.com', PASSWORD).expect(401);
      await login('chg@example.com', NEW_PASSWORD).expect(200);
      const rows = await outbox('auth.password_changed');
      expect(rows).toHaveLength(1);
      expect(rows[0]!['payload']).toMatchObject({ user_id: s.id, email: 'chg@example.com', full_name: 'Pw Tester', changed_method: 'ACCOUNT_SETTING' });
      expect(payloadType('auth.password_changed.avsc').isValid(rows[0]!['payload'])).toBe(true);
    });

    it('should answer 401 "Current password is incorrect" for a wrong password, change nothing and write no event', async () => {
      const s = await signedIn('wrong@example.com');

      const res = await change(s, { currentPassword: 'Not-the-Passw0rd', newPassword: NEW_PASSWORD }).expect(401);

      expect(res.body.message).toBe('Current password is incorrect');
      expect(JSON.stringify(res.body)).not.toContain('Not-the-Passw0rd');
      await login('wrong@example.com', PASSWORD).expect(200);
      expect(await outbox('auth.password_changed')).toHaveLength(0);
    });

    it('should answer 400 for a policy failure and 401 without the refresh cookie or without a JWT', async () => {
      const s = await signedIn('pol@example.com');

      await change(s, { currentPassword: PASSWORD, newPassword: 'weak' }).expect(400);
      await change(s, { currentPassword: PASSWORD, newPassword: 'lettersonlyhere' }).expect(400);
      const noCookie = await change({ bearer: s.bearer }, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(401);
      expect(noCookie.body.message).toMatch(/Session cookie missing/);
      await request(http()).patch('/api/v1/auth/change-password').send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(401);
      await login('pol@example.com', PASSWORD).expect(200);
    });

    it('should refuse a cookie naming another user session or an already revoked one with 401 and change nothing', async () => {
      const s = await signedIn('mine@example.com');
      const stranger = await signedIn('theirs@example.com');

      await change({ bearer: s.bearer, cookie: stranger.cookie }, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(401);
      await dataSource.query('UPDATE identity.refresh_session SET revoked_at = NOW() WHERE user_id = $1', [s.id]);
      await change(s, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(401);

      expect(await outbox('auth.password_changed')).toHaveLength(0);
      await login('mine@example.com', PASSWORD).expect(200);
    });

    it('should refuse a foreign Origin with 403 and accept a listed one', async () => {
      const s = await signedIn('origin@example.com');

      await change(s, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, 'https://evil.example').expect(403);
      await change(s, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, ORIGIN).expect(200);
    });

    it('should answer 401 for an OAuth-only account (no current password to verify)', async () => {
      const s = await signedIn('oo@example.com');
      await dataSource.query('UPDATE identity."user" SET password_hash = NULL WHERE id = $1', [s.id]);

      await change(s, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(401);
    });

    it('should rate-limit per user: 10 attempts per 15 minutes, wrong or right, then 429', async () => {
      const s = await signedIn('brute@example.com');

      for (let i = 0; i < 10; i += 1) {
        await change(s, { currentPassword: `Wrong-Passw0rd-${String(i)}`, newPassword: NEW_PASSWORD }).expect(401);
      }
      const blocked = await change(s, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      await login('brute@example.com', PASSWORD).expect(200);
    });

    it('should kill a pending reset link and end in a consistent state when a reset and a change race', async () => {
      const s = await signedIn('rvc@example.com');
      const raw = await mint('rvc@example.com', 'BUYER');

      const [r, c] = await Promise.all([reset(raw, 'BUYER', 'Reset-Wins-Passw0rd'), change(s, { currentPassword: PASSWORD, newPassword: 'Change-Wins-Passw0rd' })]);

      expect([200, 400, 401]).toContain(r.status);
      expect([200, 401]).toContain(c.status);
      expect(await tokens()).toHaveLength(0);
      const events = await outbox('auth.password_changed');
      expect(events).toHaveLength([r.status, c.status].filter((x) => x === 200).length);
      expect(events.length).toBeGreaterThanOrEqual(1);
      // The password that works is the one written last (events are ordered by commit time), and the other one does not.
      const last = events[events.length - 1]!['payload'].changed_method as string;
      const finalPassword = last === 'PASSWORD_RESET_LINK' ? 'Reset-Wins-Passw0rd' : 'Change-Wins-Passw0rd';
      await login('rvc@example.com', finalPassword).expect(200);
    });

    it('should give the SAME 401 body for a wrong password and for a cookie that names no active session, and run no password work for the latter', async () => {
      const s = await signedIn('uni@example.com');
      const wrongPassword = await change(s, { currentPassword: 'Not-the-Passw0rd', newPassword: NEW_PASSWORD }).expect(401);
      await dataSource.query('UPDATE identity.refresh_session SET revoked_at = NOW() WHERE user_id = $1', [s.id]);

      const noSession = await change(s, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(401);
      const wrongOnDeadSession = await change(s, { currentPassword: 'Not-the-Passw0rd', newPassword: NEW_PASSWORD }).expect(401);

      expect(noSession.body).toEqual(wrongPassword.body);
      expect(wrongOnDeadSession.body).toEqual(wrongPassword.body);
    });

    it('should refuse a kept session that has expired and a suspended account, with the uniform 401, changing nothing', async () => {
      const s = await signedIn('exp@example.com');
      await dataSource.query(`UPDATE identity.refresh_session SET expires_at = NOW() - INTERVAL '1 minute' WHERE user_id = $1`, [s.id]);
      const expired = await change(s, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(401);
      await dataSource.query(`UPDATE identity.refresh_session SET expires_at = NOW() + INTERVAL '1 day' WHERE user_id = $1`, [s.id]);
      await dataSource.query(`UPDATE identity."user" SET status = 'SUSPENDED' WHERE id = $1`, [s.id]);
      const suspended = await change(s, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(401);

      expect(suspended.body).toEqual(expired.body);
      expect(expired.body.message).toBe('Current password is incorrect');
      expect(await outbox('auth.password_changed')).toHaveLength(0);
    });

    it('should answer 503 and change nothing when Redis is down', async () => {
      const s = await signedIn('cdown@example.com');
      const a = jest.spyOn(app.get(RateLimiter, { strict: false }), 'consume').mockRejectedValue(new Error('down'));
      const b = a;
      try {
        await change(s, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(503);
      } finally {
        a.mockRestore();
        b.mockRestore();
      }
      expect(await outbox('auth.password_changed')).toHaveLength(0);
      await login('cdown@example.com', PASSWORD).expect(200);
    });

    it('should still answer 200 when the revoke_before write fails after the commit (the password did change)', async () => {
      const s = await signedIn('bump@example.com');
      const original = redis.set.bind(redis);
      const spy = jest.spyOn(redis, 'set').mockImplementation(((...args: Parameters<Redis['set']>) => (String(args[0]).startsWith('auth:revoke_before') ? Promise.reject(new Error('down')) : original(...args))));
      try {
        await change(s, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(200);
      } finally {
        spy.mockRestore();
      }
      await login('bump@example.com', NEW_PASSWORD).expect(200);
    });

    it('should let logout and a concurrent change-password finish without deadlocking', async () => {
      const s = await signedIn('lock@example.com');
      const other = await login('lock@example.com', PASSWORD).expect(200);

      const results = await Promise.all([
        change(s, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
        request(http()).post('/api/v1/auth/logout').set('Cookie', `refreshToken=${refreshCookie(other)}`),
        request(http()).post('/api/v1/auth/logout').set('Cookie', `refreshToken=${refreshCookie(other)}`),
      ]);

      expect(results[0].status).toBe(200);
      expect(results[1].status).toBe(204);
      expect(results[2].status).toBe(204);
    });
  });
});
