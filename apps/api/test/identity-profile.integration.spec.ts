/* eslint-disable @typescript-eslint/no-unsafe-argument -- Row values come straight from SQL */
/**
 * Profile, business logo and saved addresses (#250, #251, #255) on a REAL Postgres (all migrations) and a REAL Redis, through the
 * real JwtAuthGuard, global pipe, exception filter and logger.
 *
 * Object storage: by DEFAULT an in-memory fake that applies the same key/type/size policy as the adapter (support/in-memory-object-storage.ts).
 * With MINIO_INTEGRATION=1 (and MINIO_ENDPOINT, MINIO_PUBLIC_ENDPOINT, MINIO_ACCESS_KEY, MINIO_SECRET_KEY in the environment, the compose
 * MinIO running and minio-init done) the SAME tests run against the real MinIO adapter, and the presigned URL is also fetched over HTTP.
 */
import { Global, Module, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type Redis from 'ioredis';
import sharp from 'sharp';
import request from 'supertest';
import type { App } from 'supertest/types';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { DataSource } from 'typeorm';

import { IdentityHttpModule } from '@identity/http';
import { OBJECT_STORAGE, type ObjectStorage } from '@lib/contracts';
import { MinioObjectStorage, minioOptionsFromEnv } from '@lib/integrations/minio';
import { REDIS_CLIENT, TokenRevocationModule } from '@lib/platform/redis';
import { AppLoggerModule, configureApp, configureObservability, JwtAuthGuard } from '@lib/shared';

import { InMemoryObjectStorage } from './support/in-memory-object-storage';
import { startTestDatabase, type TestDatabase } from '../../../tools/test-db';
import { InterimReadersModule } from '../src/interim/interim-readers.module';

jest.setTimeout(300_000);

const JWT_SECRET = 'identity-profile-it-secret-'.padEnd(48, '0');
const PASSWORD = 'Passw0rdOK';
const REAL_MINIO = process.env['MINIO_INTEGRATION'] === '1';
const PUBLIC_ENDPOINT = REAL_MINIO ? (process.env['MINIO_PUBLIC_ENDPOINT'] ?? '') : 'http://files.example.test:9000';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

function globalDataSourceModule(dataSource: DataSource): new () => object {
  @Global()
  @Module({ providers: [{ provide: DataSource, useValue: dataSource }], exports: [DataSource] })
  class TestDatabaseModule {}
  return TestDatabaseModule;
}

const image = (format: 'png' | 'jpeg' | 'webp', width = 64, height = 32): Promise<Buffer> => sharp({ create: { width, height, channels: 3, background: '#0044cc' } })[format]().toBuffer();

describe(`identity: profile, logo and addresses (real Postgres + Redis, ${REAL_MINIO ? 'REAL MinIO' : 'in-memory ObjectStorage fake'})`, () => {
  let db: TestDatabase;
  let dataSource: DataSource;
  let redisContainer: StartedTestContainer;
  let app: INestApplication;
  let redis: Redis;
  let storage: ObjectStorage;
  let fake: InMemoryObjectStorage | undefined;
  const logLines: string[] = [];
  let ipCounter = 0;
  const http = (): App => app.getHttpServer() as App;
  const ip = (): string => {
    ipCounter += 1;
    return `198.51.${String(Math.floor(ipCounter / 250))}.${String(ipCounter % 250)}`;
  };
  const rowOf = async (id: string): Promise<Row> => (await dataSource.query<Row[]>('SELECT * FROM identity."user" WHERE id = $1', [id]))[0]!;
  const addressRows = (userId: string): Promise<Row[]> => dataSource.query('SELECT * FROM identity.address WHERE user_id = $1 ORDER BY created_at, id', [userId]);

  interface Account {
    id: string;
    token: string;
    email: string;
  }
  let emailCounter = 0;
  /** A real registration (it owns hashing and token minting); then the role set is adjusted when a test needs it. */
  async function account(accountType: 'B2C' | 'B2B', roles?: string[]): Promise<Account> {
    emailCounter += 1;
    const email = `profile-${String(emailCounter)}@example.com`;
    const res = await request(http()).post('/api/v1/auth/register').set('X-Forwarded-For', ip()).send({ email, password: PASSWORD, fullName: 'Prof Tester', accountType }).expect(201);
    const id = res.body.user.id as string;
    let token = res.body.accessToken as string;
    if (roles !== undefined) {
      await dataSource.query('UPDATE identity."user" SET roles = $2 WHERE id = $1', [id, roles]);
      const login = await request(http()).post('/api/v1/auth/login').set('X-Forwarded-For', ip()).send({ email, password: PASSWORD, portal: roles.includes('BUYER') ? 'BUYER' : 'SELLER' });
      token = login.body.accessToken as string;
    }
    return { id, token, email };
  }
  const as = (a: Account) => ({ Authorization: `Bearer ${a.token}`, 'X-Forwarded-For': ip() });
  const ADDRESS = { label: 'Home', recipientName: 'Ada Lovelace', addressLine1: '1 Main Street', addressLine2: 'Unit 4', city: 'Bangkok', stateRegion: 'Bangkok', postalCode: '10110', countryCode: 'TH' };
  const createAddress = (a: Account, over: Row = {}): request.Test => request(http()).post('/api/v1/profile/addresses').set(as(a)).send({ ...ADDRESS, ...over });
  const upload = (a: Account, buf: Buffer, contentType = 'image/png', filename = 'logo.png'): request.Test =>
    request(http()).post('/api/v1/profile/me/logo').set(as(a)).attach('logo', buf, { filename, contentType });

  beforeAll(async () => {
    db = await startTestDatabase();
    dataSource = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
    redisContainer = await new GenericContainer('redis:7-alpine').withExposedPorts(6379).withWaitStrategy(Wait.forLogMessage('Ready to accept connections')).start();
    if (REAL_MINIO) {
      storage = new MinioObjectStorage(minioOptionsFromEnv(process.env));
    } else {
      fake = new InMemoryObjectStorage(PUBLIC_ENDPOINT);
      storage = fake;
    }
    @Module({ providers: [{ provide: OBJECT_STORAGE, useValue: storage }], exports: [OBJECT_STORAGE] })
    class StorageModule {}
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ NODE_ENV: 'production', SERVICE_NAME: 'aliceut-api-test', LOG_LEVEL: 'info', JWT_SECRET, REDIS_URL: `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`, ALLOWED_ORIGINS: 'http://localhost:4200', AUTH_HASH_CONCURRENCY: 4, AUTH_REGISTER_HASH_CONCURRENCY: 2 })],
        }),
        // Every log line (pino JSON) lands here, so the PII tests read what a real deployment would write.
        AppLoggerModule.forRoot({ write: (line: string) => void logLines.push(line) }),
        globalDataSourceModule(dataSource),
        TokenRevocationModule,
        IdentityHttpModule.register({ providers: [InterimReadersModule, StorageModule] }),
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
    logLines.length = 0;
    fake?.objects.clear();
  });

  afterAll(async () => {
    await app.close();
    await dataSource.destroy();
    await redisContainer.stop();
    await db.stop();
  });

  describe('GET and PATCH /profile/me', () => {
    it('should return the documented shape for a B2C account, with no business fields', async () => {
      const a = await account('B2C');

      const res = await request(http()).get('/api/v1/profile/me').set(as(a)).expect(200);

      expect(res.body).toEqual({
        data: { id: a.id, email: a.email, fullName: 'Prof Tester', roles: ['BUYER'], emailVerified: false, accountType: 'B2C', sellerKycStatus: null, sellerSuspensionStatus: null, preferredCurrency: null, businessName: null, businessLogoUrl: null },
      });
    });

    it('should update fullName, a supported currency and (B2B) businessName, and persist them', async () => {
      const a = await account('B2B');

      const res = await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ fullName: '  New Name  ', preferredCurrency: 'THB', businessName: 'Acme Co' }).expect(200);

      expect(res.body.data).toMatchObject({ fullName: 'New Name', preferredCurrency: 'THB', businessName: 'Acme Co', accountType: 'B2B' });
      expect(await rowOf(a.id)).toMatchObject({ full_name: 'New Name', preferred_currency: 'THB', business_name: 'Acme Co' });
    });

    it('should set the currency back to Auto with null, and leave unsent fields alone', async () => {
      const a = await account('B2C');
      await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ preferredCurrency: 'SGD' }).expect(200);

      const res = await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ preferredCurrency: null }).expect(200);

      expect(res.body.data).toMatchObject({ preferredCurrency: null, fullName: 'Prof Tester' });
      expect((await rowOf(a.id)).preferred_currency).toBeNull();
    });

    it.each(['USD', 'THB', 'JPY', 'SGD'])('should accept the seller-priceable currency %s', async (code) => {
      const a = await account('B2C');
      await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ preferredCurrency: code }).expect(200);
    });

    it.each([['EUR'], ['usd'], ['AUTO'], ['US'], [123]])('should answer 400 for the preferredCurrency %p and change nothing', async (value) => {
      const a = await account('B2C');

      await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ preferredCurrency: value }).expect(400);

      expect((await rowOf(a.id)).preferred_currency).toBeNull();
    });

    it.each([
      ['email', { email: 'new@example.com' }],
      ['roles', { roles: ['ADMIN'] }],
      ['accountType', { accountType: 'B2B' }],
      ['emailVerified', { emailVerified: true }],
      ['status', { status: 'SUSPENDED' }],
      ['passwordHash', { passwordHash: 'x' }],
      ['password_hash', { password_hash: 'x' }],
      ['businessLogoStorageKey', { businessLogoStorageKey: 'logos/x' }],
      ['id', { id: '019b1000-0000-7000-8000-000000000001' }],
    ])('should answer 400 for a body that sets %s, and write nothing', async (_name, body) => {
      const a = await account('B2B');
      const before = await rowOf(a.id);

      const res = await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ fullName: 'Changed Name', ...body }).expect(400);

      expect(res.body.error).toBe('BAD_REQUEST');
      expect(await rowOf(a.id)).toEqual(before);
    });

    it('should answer 400 for fullName outside 2-80 characters', async () => {
      const a = await account('B2C');
      await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ fullName: 'A' }).expect(400);
      await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ fullName: 'x'.repeat(81) }).expect(400);
    });

    it('should answer 422 for businessName on a B2C account and change nothing, even alongside valid fields', async () => {
      const a = await account('B2C');

      const res = await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ fullName: 'Should Not Apply', businessName: 'Acme' }).expect(422);

      expect(res.body.message).toBe('Business fields require B2B account');
      expect(await rowOf(a.id)).toMatchObject({ full_name: 'Prof Tester', business_name: null });
    });

    it('should clear businessName with null on a B2B account', async () => {
      const a = await account('B2B');
      await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ businessName: 'Acme' }).expect(200);

      const res = await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ businessName: null }).expect(200);

      expect(res.body.data.businessName).toBeNull();
    });

    it('should answer 401 without a token', async () => {
      await request(http()).get('/api/v1/profile/me').expect(401);
      await request(http()).patch('/api/v1/profile/me').send({ fullName: 'Nope Nope' }).expect(401);
      await request(http()).post('/api/v1/profile/me/logo').expect(401);
    });

    it('should serve a seller (no BUYER role) their profile with the seller standing claims', async () => {
      const seller = await account('B2C', ['SELLER']);
      await dataSource.query(
        `INSERT INTO seller.seller_profile (user_id, business_name, tax_id, address_line_1, city, postal_code, country_code, kyc_status, suspension_status, created_at, updated_at)
         VALUES ($1, 'Store', 'T', '1 St', 'BKK', '10110', 'TH', 'APPROVED', 'SUSPENDED', now(), now())`,
        [seller.id],
      );

      const res = await request(http()).get('/api/v1/profile/me').set(as(seller)).expect(200);

      expect(res.body.data).toMatchObject({ roles: ['SELLER'], sellerKycStatus: 'APPROVED', sellerSuspensionStatus: 'SUSPENDED' });
    });
  });

  describe('POST /profile/me/logo', () => {
    it('should store a server-named logos/{userId}/ key (never a URL), return a presigned URL for the public endpoint, and serve it on GET', async () => {
      const a = await account('B2B');

      const res = await upload(a, await image('png'), 'image/png', '../../etc/passwd.png').expect(200);

      const key = (await rowOf(a.id)).business_logo_storage_key as string;
      expect(key).toMatch(new RegExp(`^logos/${a.id}/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}\\.png$`));
      expect(key).not.toContain('passwd');
      expect(key).not.toMatch(/^[a-z][a-z0-9+.-]*:\/\//i);
      const url = new URL(res.body.data.businessLogoUrl as string);
      expect(url.origin).toBe(new URL(PUBLIC_ENDPOINT).origin);
      expect(url.pathname).toContain(key);
      expect(url.pathname).not.toContain('minio:9000');
      expect(res.body.data.businessLogoUrl).toMatch(/Expires=3600/);
      expect(JSON.stringify(await rowOf(a.id))).not.toContain('http');
      const profile = await request(http()).get('/api/v1/profile/me').set(as(a)).expect(200);
      expect(new URL(profile.body.data.businessLogoUrl as string).pathname).toContain(key);
      expect(await storage.stat('userAssets', key)).toMatchObject({ contentType: 'image/png' });
    });

    it('should serve the presigned URL over HTTP when running against the real MinIO', async () => {
      if (!REAL_MINIO) return;
      const a = await account('B2B');
      const res = await upload(a, await image('png')).expect(200);

      const fetched = await fetch(res.body.data.businessLogoUrl as string);

      expect(fetched.status).toBe(200);
      expect(fetched.headers.get('content-type')).toBe('image/png');
    });

    it.each([
      ['png', 'image/png', 'png'],
      ['jpeg', 'image/jpeg', 'jpg'],
      ['webp', 'image/webp', 'webp'],
    ] as const)('should accept a real %s and name the key by the detected type', async (format, mime, ext) => {
      const a = await account('B2B');

      await upload(a, await image(format), mime, `anything.${ext}`).expect(200);

      expect((await rowOf(a.id)).business_logo_storage_key).toMatch(new RegExp(`\\.${ext}$`));
    });

    it('should resize an image over 800x800 down to fit and keep the aspect ratio', async () => {
      const a = await account('B2B');
      await upload(a, await image('png', 1600, 800)).expect(200);

      const stored = await storage.get('userAssets', (await rowOf(a.id)).business_logo_storage_key as string);

      expect(await sharp(stored).metadata()).toMatchObject({ width: 800, height: 400, format: 'png' });
    });

    it('should delete the previous object after the swap, leaving exactly one', async () => {
      const a = await account('B2B');
      await upload(a, await image('png')).expect(200);
      const first = (await rowOf(a.id)).business_logo_storage_key as string;

      await upload(a, await image('jpeg'), 'image/jpeg', 'b.jpg').expect(200);
      const second = (await rowOf(a.id)).business_logo_storage_key as string;

      expect(second).not.toBe(first);
      await expect(storage.stat('userAssets', first)).rejects.toMatchObject({ reason: 'not_found' });
      await expect(storage.stat('userAssets', second)).resolves.toBeDefined();
    });

    it('should leave one stored object and a consistent row after parallel uploads by one user', async () => {
      const a = await account('B2B');
      const buf = await image('png');

      const results = await Promise.all([1, 2, 3, 4, 5].map(() => upload(a, buf).then((r) => r.status)));

      expect(results.every((s) => s === 200)).toBe(true);
      const key = (await rowOf(a.id)).business_logo_storage_key as string;
      await expect(storage.stat('userAssets', key)).resolves.toBeDefined();
      if (fake) {
        const mine = [...fake.objects.keys()].filter((k) => k.includes(`logos/${a.id}/`));
        expect(mine).toEqual([`userAssets/${key}`]);
      }
    });

    it.each([
      ['an SVG declared as png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'image/png', 'a.png'],
      ['an SVG declared as svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'image/svg+xml', 'a.svg'],
      ['HTML declared as jpeg', Buffer.from('<!doctype html><script>alert(1)</script>'), 'image/jpeg', 'a.jpg'],
      ['plain text declared as png', Buffer.from('not an image at all'), 'image/png', 'a.png'],
      ['a GIF declared as png', Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1'), 'image/png', 'a.png'],
      ['a PNG signature with garbage after it', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 9)]), 'image/png', 'a.png'],
      ['an octet-stream upload', Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'application/octet-stream', 'a.png'],
    ])('should answer 400 for %s and store nothing', async (_name, buf, contentType, filename) => {
      const a = await account('B2B');

      await upload(a, buf, contentType, filename).expect(400);

      expect((await rowOf(a.id)).business_logo_storage_key).toBeNull();
      if (fake) expect(fake.objects.size).toBe(0);
    });

    it('should refuse a real PNG whose declared Content-Type says jpeg', async () => {
      const a = await account('B2B');
      await upload(a, await image('png'), 'image/jpeg', 'a.jpg').expect(400);
      expect((await rowOf(a.id)).business_logo_storage_key).toBeNull();
    });

    it('should answer 400 for a file over 2 MB, before it is stored', async () => {
      const a = await account('B2B');
      const big = Buffer.concat([await image('png'), Buffer.alloc(2 * 1024 * 1024, 0)]);

      await upload(a, big).expect(400);

      expect((await rowOf(a.id)).business_logo_storage_key).toBeNull();
    });

    it('should answer 400 when no file is sent, and for a wrong field name', async () => {
      const a = await account('B2B');
      await request(http()).post('/api/v1/profile/me/logo').set(as(a)).expect(400);
      await request(http()).post('/api/v1/profile/me/logo').set(as(a)).attach('file', await image('png'), { filename: 'a.png', contentType: 'image/png' }).expect(400);
    });

    it('should answer 422 for a B2C account and store nothing', async () => {
      const a = await account('B2C');

      const res = await upload(a, await image('png')).expect(422);

      expect(res.body.message).toBe('Business logo requires B2B account');
      expect((await rowOf(a.id)).business_logo_storage_key).toBeNull();
      if (fake) expect(fake.objects.size).toBe(0);
    });

    it('should hide the business fields of a B2C row that somehow holds them', async () => {
      const a = await account('B2C');
      await dataSource.query(`UPDATE identity."user" SET business_name = 'Leftover', business_logo_storage_key = $2 WHERE id = $1`, [a.id, `logos/${a.id}/019b1000-0000-7000-8000-0000000000b1.png`]);

      const res = await request(http()).get('/api/v1/profile/me').set(as(a)).expect(200);

      expect(res.body.data).toMatchObject({ businessName: null, businessLogoUrl: null });
    });

    it('should rate-limit uploads per user (10 per hour) with a 429', async () => {
      const a = await account('B2B');
      const buf = await image('png', 8, 8);
      for (let i = 0; i < 10; i += 1) await upload(a, buf).expect(200);

      const res = await upload(a, buf).expect(429);

      expect(res.headers['retry-after']).toBeDefined();
    });

    it('should not write the upload bytes, key or URL into any log line', async () => {
      const a = await account('B2B');
      const res = await upload(a, await image('png')).expect(200);
      const key = (await rowOf(a.id)).business_logo_storage_key as string;

      const logs = logLines.join('\n');

      expect(logs).not.toContain(res.body.data.businessLogoUrl);
      expect(logs).not.toContain('X-Amz-Signature');
      expect(logs).not.toContain(key);
    });
  });

  describe('caching and echo semantics', () => {
    it('should send Cache-Control: no-store on every profile and address route, success and error alike (real IdentityHttpModule)', async () => {
      const a = await account('B2C');
      const id = (await createAddress(a).expect(201)).body.data.id as string;
      const responses = [
        await request(http()).get('/api/v1/profile/me').set(as(a)).expect(200),
        await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ fullName: 'Cache Check' }).expect(200),
        await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ email: 'x@example.com' }).expect(400),
        await request(http()).get('/api/v1/profile/addresses').set(as(a)).expect(200),
        await createAddress(a, { countryCode: 'zz' }).expect(400),
        await request(http()).patch(`/api/v1/profile/addresses/${id}/default`).set(as(a)).expect(200),
        await request(http()).delete(`/api/v1/profile/addresses/${id}`).set(as(a)).expect(204),
        await request(http()).post('/api/v1/profile/me/logo').set(as(a)).expect(422),
        await request(http()).get('/api/v1/profile/me').expect(401),
      ];

      for (const res of responses) expect(res.headers['cache-control']).toBe('no-store');
    });

    it('should treat PATCH {"businessName": null} on a B2C account as a no-op (a client echoing GET), but 422 for a real name', async () => {
      const a = await account('B2C');

      const echoed = await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ businessName: null, fullName: 'Echo Name' }).expect(200);
      await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ businessName: 'Acme' }).expect(422);

      expect(echoed.body.data).toMatchObject({ fullName: 'Echo Name', businessName: null });
      expect((await rowOf(a.id)).business_name).toBeNull();
    });

    it('should answer 404 to an empty PATCH of another user\'s address, and 400 to an empty PATCH of one\'s own', async () => {
      const owner = await account('B2C');
      const other = await account('B2C');
      const id = (await createAddress(owner).expect(201)).body.data.id as string;

      await request(http()).patch(`/api/v1/profile/addresses/${id}`).set(as(other)).send({}).expect(404);
      await request(http()).patch(`/api/v1/profile/addresses/${id}`).set(as(owner)).send({}).expect(400);
    });
  });

  describe('B2B flag (#255)', () => {
    it('should carry account_type in the access token at registration and keep it through login and refresh', async () => {
      const b2b = await account('B2B');
      const claims = (token: string): Row => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as Row;

      expect(claims(b2b.token)).toMatchObject({ sub: b2b.id, account_type: 'B2B' });
      const login = await request(http()).post('/api/v1/auth/login').set('X-Forwarded-For', ip()).send({ email: b2b.email, password: PASSWORD, portal: 'BUYER' }).expect(200);
      expect(claims(login.body.accessToken as string)).toMatchObject({ account_type: 'B2B' });
      const cookie = (login.headers['set-cookie'] as unknown as string[]).find((c) => c.includes('refreshToken='))!.split(';')[0]!;
      const refreshed = await request(http()).post('/api/v1/auth/refresh').set('X-Forwarded-For', ip()).set('Cookie', cookie).expect(200);
      expect(claims(refreshed.body.accessToken as string)).toMatchObject({ account_type: 'B2B' });
      const c2c = await account('B2C');
      expect(claims(c2c.token)).toMatchObject({ account_type: 'B2C' });
    });

    it('should not let a profile write change account_type (it is only set at registration)', async () => {
      const a = await account('B2C');
      await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ accountType: 'B2B' }).expect(400);
      expect((await rowOf(a.id)).account_type).toBe('B2C');
    });
  });

  describe('saved addresses', () => {
    it('should answer 200 with an empty list for an account with none', async () => {
      const a = await account('B2C');
      const res = await request(http()).get('/api/v1/profile/addresses').set(as(a)).expect(200);
      expect(res.body).toEqual({ data: [] });
    });

    it('should make the first address the default and later ones not, and list the default first', async () => {
      const a = await account('B2C');
      const first = await createAddress(a, { recipientName: 'First' }).expect(201);
      const second = await createAddress(a, { recipientName: 'Second' }).expect(201);

      expect(first.body.data).toMatchObject({ isDefault: true, recipientName: 'First', countryCode: 'TH', label: 'Home' });
      expect(second.body.data.isDefault).toBe(false);
      const list = await request(http()).get('/api/v1/profile/addresses').set(as(a)).expect(200);
      expect((list.body.data as Row[]).map((x): unknown => x['recipientName'])).toEqual(['First', 'Second']);
      expect(Object.keys(list.body)).toEqual(['data']);
    });

    it('should store optional fields as null, trim strings, and never take is_default or user_id from the body', async () => {
      const a = await account('B2C');

      const res = await createAddress(a, { label: undefined, addressLine2: undefined, stateRegion: undefined, recipientName: '  Padded  ' }).expect(201);

      expect(res.body.data).toMatchObject({ label: null, addressLine2: null, stateRegion: null, recipientName: 'Padded' });
      await createAddress(a, { isDefault: true }).expect(400);
      await createAddress(a, { userId: a.id }).expect(400);
    });

    it('should reject an 11th address with 422 and the spec message', async () => {
      const a = await account('B2C');
      for (let i = 0; i < 10; i += 1) await createAddress(a, { recipientName: `R${String(i)}` }).expect(201);

      const res = await createAddress(a).expect(422);

      expect(res.body.message).toBe('Address limit reached (max 10)');
      expect(await addressRows(a.id)).toHaveLength(10);
    });

    it('should end with exactly 10 addresses and exactly one default after 12 parallel creates', async () => {
      const a = await account('B2C');

      const statuses = await Promise.all(Array.from({ length: 12 }, (_v, i) => createAddress(a, { recipientName: `P${String(i)}` }).then((r) => r.status)));

      expect(statuses.filter((s) => s === 201)).toHaveLength(10);
      expect(statuses.filter((s) => s === 422)).toHaveLength(2);
      const rows = await addressRows(a.id);
      expect(rows).toHaveLength(10);
      expect(rows.filter((r) => r.is_default)).toHaveLength(1);
    });

    it('should keep exactly one default under many parallel set-default calls', async () => {
      const a = await account('B2C');
      const ids: string[] = [];
      for (let i = 0; i < 6; i += 1) ids.push((await createAddress(a, { recipientName: `S${String(i)}` }).expect(201)).body.data.id as string);

      const results = await Promise.all(ids.flatMap((id) => [id, id]).map((id) => request(http()).patch(`/api/v1/profile/addresses/${id}/default`).set(as(a)).then((r) => r.status)));

      expect(results.every((s) => s === 200)).toBe(true);
      const rows = await addressRows(a.id);
      expect(rows.filter((r) => r.is_default)).toHaveLength(1);
    });

    it('should never show zero or two defaults to a reader while set-default calls run', async () => {
      const a = await account('B2C');
      const ids: string[] = [];
      for (let i = 0; i < 4; i += 1) ids.push((await createAddress(a, { recipientName: `W${String(i)}` }).expect(201)).body.data.id as string);
      let stop = false;
      const observed = new Set<number>();
      const reader = (async (): Promise<void> => {
        while (!stop) {
          const rows = await dataSource.query<Array<{ n: number }>>('SELECT count(*) FILTER (WHERE is_default)::int AS n FROM identity.address WHERE user_id = $1', [a.id]);
          observed.add(rows[0]!.n);
        }
      })();

      for (let round = 0; round < 3; round += 1) {
        await Promise.all(ids.map((id) => request(http()).patch(`/api/v1/profile/addresses/${id}/default`).set(as(a))));
      }
      stop = true;
      await reader;

      expect([...observed]).toEqual([1]);
    });

    it('should move the default atomically and return the promoted address', async () => {
      const a = await account('B2C');
      const first = (await createAddress(a).expect(201)).body.data.id as string;
      const second = (await createAddress(a).expect(201)).body.data.id as string;

      const res = await request(http()).patch(`/api/v1/profile/addresses/${second}/default`).set(as(a)).expect(200);

      expect(res.body.data).toMatchObject({ id: second, isDefault: true });
      expect((await addressRows(a.id)).map((r): unknown[] => [r['id'], r['is_default']])).toEqual([[first, false], [second, true]]);
    });

    it('should have the database itself refuse a second default for one user', async () => {
      const a = await account('B2C');
      await createAddress(a).expect(201);

      await expect(
        dataSource.query(
          `INSERT INTO identity.address (user_id, recipient_name, address_line_1, city, postal_code, country_code, is_default, created_at, updated_at) VALUES ($1, 'x', 'x', 'x', '1', 'TH', true, now(), now())`,
          [a.id],
        ),
      ).rejects.toMatchObject({ code: '23505' });
    });

    it('should update only the sent fields and keep the default flag', async () => {
      const a = await account('B2C');
      const id = (await createAddress(a).expect(201)).body.data.id as string;

      const res = await request(http()).patch(`/api/v1/profile/addresses/${id}`).set(as(a)).send({ city: ' Chiang Mai ', addressLine2: null, countryCode: 'JP' }).expect(200);

      expect(res.body.data).toMatchObject({ id, city: 'Chiang Mai', addressLine2: null, countryCode: 'JP', recipientName: 'Ada Lovelace', isDefault: true });
    });

    it('should answer 400 for an empty PATCH, for isDefault, and for null in a required field', async () => {
      const a = await account('B2C');
      const id = (await createAddress(a).expect(201)).body.data.id as string;

      await request(http()).patch(`/api/v1/profile/addresses/${id}`).set(as(a)).send({}).expect(400);
      await request(http()).patch(`/api/v1/profile/addresses/${id}`).set(as(a)).send({ isDefault: false }).expect(400);
      await request(http()).patch(`/api/v1/profile/addresses/${id}`).set(as(a)).send({ city: null }).expect(400);
    });

    it.each([
      ['a missing required field', { city: undefined }],
      ['a blank required field', { recipientName: '   ' }],
      ['a lower-case country code', { countryCode: 'th' }],
      ['a three-letter country code', { countryCode: 'THA' }],
      ['a one-letter country code', { countryCode: 'T' }],
      ['a numeric country code', { countryCode: 66 }],
      ['an over-long line', { addressLine1: 'x'.repeat(201) }],
      ['an over-long postal code', { postalCode: '1'.repeat(21) }],
      ['a postal code with markup', { postalCode: '<b>1</b>' }],
      ['a control character', { recipientName: 'Ada\u0000' }],
      ['an unknown property', { nickname: 'x' }],
    ])('should answer 400 for %s and insert nothing', async (_name, over) => {
      const a = await account('B2C');

      const res = await createAddress(a, over).expect(400);

      expect(res.body.error).toBe('BAD_REQUEST');
      expect(await addressRows(a.id)).toHaveLength(0);
    });

    it("should answer 404, never 403, for another user's address on every id route, and change nothing", async () => {
      const owner = await account('B2C');
      const other = await account('B2C');
      const id = (await createAddress(owner).expect(201)).body.data.id as string;
      const before = await addressRows(owner.id);

      await request(http()).patch(`/api/v1/profile/addresses/${id}`).set(as(other)).send({ city: 'Hijack' }).expect(404);
      await request(http()).patch(`/api/v1/profile/addresses/${id}/default`).set(as(other)).expect(404);
      await request(http()).delete(`/api/v1/profile/addresses/${id}`).set(as(other)).expect(404);
      const list = await request(http()).get('/api/v1/profile/addresses').set(as(other)).expect(200);

      expect(list.body.data).toEqual([]);
      expect(await addressRows(owner.id)).toEqual(before);
      expect(await addressRows(other.id)).toHaveLength(0);
    });

    it('should answer 404 for an unknown id and for a malformed id', async () => {
      const a = await account('B2C');
      await request(http()).patch('/api/v1/profile/addresses/019b1000-0000-7000-8000-0000000000ff').set(as(a)).send({ city: 'x' }).expect(404);
      await request(http()).delete('/api/v1/profile/addresses/not-a-uuid').set(as(a)).expect(404);
      await request(http()).patch('/api/v1/profile/addresses/not-a-uuid/default').set(as(a)).expect(404);
    });

    it('should answer 409 when deleting the default while others exist, and allow it after promoting another', async () => {
      const a = await account('B2C');
      const first = (await createAddress(a).expect(201)).body.data.id as string;
      const second = (await createAddress(a).expect(201)).body.data.id as string;

      const refused = await request(http()).delete(`/api/v1/profile/addresses/${first}`).set(as(a)).expect(409);
      expect(refused.body.message).toBe('Set another address as default before deleting this one.');
      expect(await addressRows(a.id)).toHaveLength(2);

      await request(http()).patch(`/api/v1/profile/addresses/${second}/default`).set(as(a)).expect(200);
      await request(http()).delete(`/api/v1/profile/addresses/${first}`).set(as(a)).expect(204);
      expect((await addressRows(a.id)).map((r): unknown[] => [r['id'], r['is_default']])).toEqual([[second, true]]);
    });

    it('should allow deleting a non-default address with 204', async () => {
      const a = await account('B2C');
      await createAddress(a).expect(201);
      const second = (await createAddress(a).expect(201)).body.data.id as string;

      await request(http()).delete(`/api/v1/profile/addresses/${second}`).set(as(a)).expect(204);

      expect(await addressRows(a.id)).toHaveLength(1);
    });

    it('should allow deleting the only address, leave no default, and make the next address the default', async () => {
      const a = await account('B2C');
      const only = (await createAddress(a).expect(201)).body.data.id as string;

      await request(http()).delete(`/api/v1/profile/addresses/${only}`).set(as(a)).expect(204);
      expect(await addressRows(a.id)).toHaveLength(0);
      const next = await createAddress(a).expect(201);

      expect(next.body.data.isDefault).toBe(true);
    });

    it('should free a slot after a delete (a full account can add again)', async () => {
      const a = await account('B2C');
      const ids: string[] = [];
      for (let i = 0; i < 10; i += 1) ids.push((await createAddress(a).expect(201)).body.data.id as string);
      await createAddress(a).expect(422);

      await request(http()).delete(`/api/v1/profile/addresses/${ids[9]!}`).set(as(a)).expect(204);

      await createAddress(a).expect(201);
    });

    it('should answer 403 on every address route to an account without the BUYER role, and 401 without a token', async () => {
      const seller = await account('B2C', ['SELLER']);
      await request(http()).get('/api/v1/profile/addresses').set(as(seller)).expect(403);
      await request(http()).post('/api/v1/profile/addresses').set(as(seller)).send(ADDRESS).expect(403);
      await request(http()).get('/api/v1/profile/addresses').expect(401);
      await request(http()).post('/api/v1/profile/addresses').send(ADDRESS).expect(401);
      expect(await addressRows(seller.id)).toHaveLength(0);
    });

    it("should keep one account's limit and default independent of another's", async () => {
      const a = await account('B2C');
      const b = await account('B2C');
      for (let i = 0; i < 10; i += 1) await createAddress(a).expect(201);

      const res = await createAddress(b).expect(201);

      expect(res.body.data.isDefault).toBe(true);
    });
  });

  describe('PII in logs', () => {
    it('should log no address field value from a create, an update, a failed validation or a 404', async () => {
      const a = await account('B2C');
      const secret = { recipientName: 'Zelda Pii-Name', addressLine1: '9 Pii Lane', addressLine2: 'Pii Flat 7', city: 'Pii-City', stateRegion: 'Pii-State', postalCode: 'PII-99999', label: 'Pii-Label' };

      const created = await createAddress(a, secret).expect(201);
      await request(http()).patch(`/api/v1/profile/addresses/${created.body.data.id as string}`).set(as(a)).send({ city: 'Pii-City-Two', recipientName: 'Zelda Pii-Name' }).expect(200);
      await createAddress(a, { ...secret, countryCode: 'zz-bad' }).expect(400);
      await request(http()).patch('/api/v1/profile/addresses/019b1000-0000-7000-8000-0000000000ff').set(as(a)).send({ city: 'Pii-City-404' }).expect(404);
      await request(http()).get('/api/v1/profile/addresses').set(as(a)).expect(200);

      const logs = logLines.join('\n');
      expect(logs.length).toBeGreaterThan(0);
      for (const needle of ['Zelda', 'Pii Lane', 'Pii Flat', 'Pii-City', 'Pii-State', 'PII-99999', 'Pii-Label']) {
        expect(logs).not.toContain(needle);
      }
    });

    it('should log no profile value from a PATCH or a failed one', async () => {
      const a = await account('B2B');

      await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ fullName: 'Pii Full-Name', businessName: 'Pii Biz-Name' }).expect(200);
      await request(http()).patch('/api/v1/profile/me').set(as(a)).send({ fullName: 'Pii Other-Name', email: 'pii-leak@example.com' }).expect(400);

      const logs = logLines.join('\n');
      expect(logs).not.toContain('Pii Full-Name');
      expect(logs).not.toContain('Pii Biz-Name');
      expect(logs).not.toContain('Pii Other-Name');
    });
  });
});
