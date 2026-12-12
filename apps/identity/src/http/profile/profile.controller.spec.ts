import { Global, Module, type ExecutionContext, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import sharp from 'sharp';
import request from 'supertest';
import type { App } from 'supertest/types';

import { RateLimiter } from '@lib/platform/redis';
import { AppLoggerModule, configureApp, configureObservability, RolesGuard, ServiceUnavailableError, UnauthorizedError, type JwtClaims } from '@lib/shared';

import { LogoUploadInterceptor } from './logo-upload.interceptor';
import { ProfileController } from './profile.controller';
import { ProfileService } from './profile.service';
import { AddressController } from '../address/address.controller';
import { AddressService } from '../address/address.service';

const USER = '019b1000-0000-7000-8000-000000000001';
const ADDRESS_ID = '019b1000-0000-7000-8000-0000000000a1';

let roles: JwtClaims['roles'] = ['BUYER'];
/** Stands in for JwtAuthGuard: a request with any Authorization header gets claims; one without gets 401. */
const fakeGuard = {
  canActivate: (ctx: ExecutionContext): boolean => {
    const req = ctx.switchToHttp().getRequest<{ headers: Record<string, string>; user?: JwtClaims }>();
    if (req.headers['authorization'] === undefined) throw new UnauthorizedError('Authentication required.');
    req.user = { sub: USER, roles, email_verified: true, account_type: 'B2B', seller_kyc_status: null, seller_suspension_status: null, iat: 1, exp: 2 };
    return true;
  },
};

@Global()
@Module({ providers: [{ provide: RateLimiter, useValue: { consume: jest.fn().mockResolvedValue({ allowed: true, limit: 100, remaining: 99, retryAfterSeconds: 60 }) } }], exports: [RateLimiter] })
class FakeRateLimitModule {}

const ADDRESS_BODY = { recipientName: 'Ada L', addressLine1: '1 Main St', city: 'Bangkok', postalCode: '10110', countryCode: 'TH' };

describe('ProfileController and AddressController (HTTP wiring with fake services)', () => {
  let app: INestApplication;
  const profile = { getProfile: jest.fn(), updateProfile: jest.fn(), uploadLogo: jest.fn() };
  const addresses = { list: jest.fn(), create: jest.fn(), update: jest.fn(), setDefault: jest.fn(), remove: jest.fn() };
  const http = (): App => app.getHttpServer() as App;
  const auth = { Authorization: 'Bearer x' };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ SERVICE_NAME: 't', LOG_LEVEL: 'fatal' })] }), AppLoggerModule.forRoot(), FakeRateLimitModule],
      controllers: [ProfileController, AddressController],
      providers: [{ provide: ProfileService, useValue: profile }, { provide: AddressService, useValue: addresses }, { provide: APP_GUARD, useValue: fakeGuard }, RolesGuard, LogoUploadInterceptor],
    }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, configureObservability(app));
    await app.init();
  });

  afterAll(async () => app.close());
  beforeEach(() => {
    roles = ['BUYER'];
    for (const fn of [...Object.values(profile), ...Object.values(addresses)]) fn.mockReset();
  });

  it.each([
    ['get', '/api/v1/profile/me'],
    ['patch', '/api/v1/profile/me'],
    ['post', '/api/v1/profile/me/logo'],
    ['get', '/api/v1/profile/addresses'],
    ['post', '/api/v1/profile/addresses'],
    ['patch', `/api/v1/profile/addresses/${ADDRESS_ID}`],
    ['delete', `/api/v1/profile/addresses/${ADDRESS_ID}`],
    ['patch', `/api/v1/profile/addresses/${ADDRESS_ID}/default`],
  ] as const)('should answer 401 to an unauthenticated %s %s', async (method, url) => {
    await request(http())[method](url).expect(401);
  });

  describe('profile', () => {
    it('should wrap the profile in data and take the owner from the token', async () => {
      profile.getProfile.mockResolvedValue({ id: USER });

      const res = await request(http()).get('/api/v1/profile/me').set(auth).expect(200);

      expect(res.body).toEqual({ data: { id: USER } });
      expect(profile.getProfile).toHaveBeenCalledWith(USER);
    });

    it.each([
      [{ email: 'x@y.z' }],
      [{ roles: ['ADMIN'] }],
      [{ accountType: 'B2B' }],
      [{ emailVerified: true }],
      [{ status: 'ACTIVE' }],
      [{ passwordHash: 'x' }],
      [{ id: USER }],
      [{ businessLogoStorageKey: 'logos/x' }],
      [{ fullName: 'A' }],
      [{ fullName: 'x'.repeat(81) }],
      [{ preferredCurrency: 'EUR' }],
      [{ preferredCurrency: 'usd' }],
      [{ preferredCurrency: 5 }],
      [{ businessName: 'x'.repeat(121) }],
      [{ businessName: '' }],
      [{ fullName: 'bad\u0000name' }],
    ])('should answer 400 for the body %j', async (body) => {
      const res = await request(http()).patch('/api/v1/profile/me').set(auth).send(body).expect(400);

      expect(res.body.error).toBe('BAD_REQUEST');
      expect(profile.updateProfile).not.toHaveBeenCalled();
    });

    it('should trim, accept the four currencies and null for Auto, and forward the DTO', async () => {
      profile.updateProfile.mockResolvedValue({ id: USER });

      await request(http()).patch('/api/v1/profile/me').set(auth).send({ fullName: '  Ada Lovelace  ', preferredCurrency: 'JPY', businessName: null }).expect(200);
      await request(http()).patch('/api/v1/profile/me').set(auth).send({ preferredCurrency: null }).expect(200);

      expect(profile.updateProfile).toHaveBeenNthCalledWith(1, USER, expect.objectContaining({ fullName: 'Ada Lovelace', preferredCurrency: 'JPY', businessName: null }));
      expect(profile.updateProfile).toHaveBeenNthCalledWith(2, USER, expect.objectContaining({ preferredCurrency: null }));
    });

    it('should answer 503 for an upload when image processing is down while the profile read still works', async () => {
      profile.uploadLogo.mockRejectedValue(new ServiceUnavailableError('Image processing is unavailable. Try again shortly.'));
      profile.getProfile.mockResolvedValue({ id: USER });
      const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#fff' } }).png().toBuffer();

      await request(http()).post('/api/v1/profile/me/logo').set(auth).attach('logo', png, { filename: 'a.png', contentType: 'image/png' }).expect(503);
      await request(http()).get('/api/v1/profile/me').set(auth).expect(200);
    });

    it('should accept a multipart logo and forward the buffer and declared type', async () => {
      profile.uploadLogo.mockResolvedValue({ businessLogoUrl: 'https://f/x' });
      const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#fff' } }).png().toBuffer();

      const res = await request(http()).post('/api/v1/profile/me/logo').set(auth).attach('logo', png, { filename: '../../evil.php', contentType: 'image/png' }).expect(200);

      expect(res.body).toEqual({ data: { businessLogoUrl: 'https://f/x' } });
      expect(profile.uploadLogo).toHaveBeenCalledWith(USER, { buffer: expect.any(Buffer) as Buffer, mimetype: 'image/png' });
    });

    it('should cut off an upload over 2 MB with the spec 400 before the service sees it', async () => {
      const res = await request(http()).post('/api/v1/profile/me/logo').set(auth).attach('logo', Buffer.alloc(2 * 1024 * 1024 + 10, 1), { filename: 'a.png', contentType: 'image/png' }).expect(400);

      expect(res.body.message).toContain('Invalid logo');
      expect(profile.uploadLogo).not.toHaveBeenCalled();
    });

    it.each([['image/svg+xml'], ['text/html'], ['application/octet-stream']])('should not hand a %s file to the service', async (contentType) => {
      profile.uploadLogo.mockResolvedValue({ businessLogoUrl: 'x' });

      await request(http()).post('/api/v1/profile/me/logo').set(auth).attach('logo', Buffer.from('<svg/>'), { filename: 'a.svg', contentType });

      expect(profile.uploadLogo).toHaveBeenCalledWith(USER, undefined);
    });

    it('should reject a second file, an unexpected field name and a text field', async () => {
      profile.uploadLogo.mockResolvedValue({ businessLogoUrl: 'x' });
      const b = Buffer.from('x');

      await request(http()).post('/api/v1/profile/me/logo').set(auth).attach('logo', b, { filename: 'a.png', contentType: 'image/png' }).attach('logo', b, { filename: 'b.png', contentType: 'image/png' }).expect(400);
      await request(http()).post('/api/v1/profile/me/logo').set(auth).attach('other', b, { filename: 'a.png', contentType: 'image/png' }).expect(400);
      await request(http()).post('/api/v1/profile/me/logo').set(auth).field('x', 'y').attach('logo', b, { filename: 'a.png', contentType: 'image/png' }).expect(400);
    });
  });

  describe('addresses', () => {
    it('should answer 403 on every address route to a token without BUYER', async () => {
      roles = ['SELLER'];

      await request(http()).get('/api/v1/profile/addresses').set(auth).expect(403);
      await request(http()).post('/api/v1/profile/addresses').set(auth).send(ADDRESS_BODY).expect(403);
      await request(http()).patch(`/api/v1/profile/addresses/${ADDRESS_ID}/default`).set(auth).expect(403);
      await request(http()).delete(`/api/v1/profile/addresses/${ADDRESS_ID}`).set(auth).expect(403);
      expect(addresses.list).not.toHaveBeenCalled();
    });

    it('should list in data with no meta', async () => {
      addresses.list.mockResolvedValue([]);

      const res = await request(http()).get('/api/v1/profile/addresses').set(auth).expect(200);

      expect(res.body).toEqual({ data: [] });
    });

    it('should create with 201, trimming strings', async () => {
      addresses.create.mockResolvedValue({ id: ADDRESS_ID });

      const res = await request(http()).post('/api/v1/profile/addresses').set(auth).send({ ...ADDRESS_BODY, recipientName: '  Ada  ', label: ' Home ', addressLine2: null }).expect(201);

      expect(res.body).toEqual({ data: { id: ADDRESS_ID } });
      expect(addresses.create).toHaveBeenCalledWith(USER, expect.objectContaining({ recipientName: 'Ada', label: 'Home', addressLine2: null }));
    });

    it.each([
      ['a missing required field', { ...ADDRESS_BODY, city: undefined }],
      ['a blank required field', { ...ADDRESS_BODY, city: '   ' }],
      ['a lower-case country', { ...ADDRESS_BODY, countryCode: 'th' }],
      ['a 3-letter country', { ...ADDRESS_BODY, countryCode: 'THA' }],
      ['a numeric country', { ...ADDRESS_BODY, countryCode: 12 }],
      ['a too-long line', { ...ADDRESS_BODY, addressLine1: 'x'.repeat(201) }],
      ['a postal code with symbols', { ...ADDRESS_BODY, postalCode: '10<110>' }],
      ['a control character', { ...ADDRESS_BODY, recipientName: 'A\u0007' }],
      ['isDefault', { ...ADDRESS_BODY, isDefault: true }],
      ['an id', { ...ADDRESS_BODY, id: ADDRESS_ID }],
      ['a userId', { ...ADDRESS_BODY, userId: USER }],
      ['null in a required field', { ...ADDRESS_BODY, recipientName: null }],
    ])('should answer 400 for %s', async (_name, body) => {
      await request(http()).post('/api/v1/profile/addresses').set(auth).send(body).expect(400);
      expect(addresses.create).not.toHaveBeenCalled();
    });

    it('should forward a partial PATCH and refuse isDefault and null required fields', async () => {
      addresses.update.mockResolvedValue({ id: ADDRESS_ID });

      await request(http()).patch(`/api/v1/profile/addresses/${ADDRESS_ID}`).set(auth).send({ city: 'Chiang Mai', stateRegion: null }).expect(200);
      await request(http()).patch(`/api/v1/profile/addresses/${ADDRESS_ID}`).set(auth).send({ isDefault: true }).expect(400);
      await request(http()).patch(`/api/v1/profile/addresses/${ADDRESS_ID}`).set(auth).send({ city: null }).expect(400);

      expect(addresses.update).toHaveBeenCalledTimes(1);
      expect(addresses.update).toHaveBeenCalledWith(USER, ADDRESS_ID, expect.objectContaining({ city: 'Chiang Mai', stateRegion: null }));
    });

    it('should answer 204 to a delete and 200 to set-default', async () => {
      addresses.remove.mockResolvedValue(undefined);
      addresses.setDefault.mockResolvedValue({ id: ADDRESS_ID, isDefault: true });

      await request(http()).delete(`/api/v1/profile/addresses/${ADDRESS_ID}`).set(auth).expect(204);
      const res = await request(http()).patch(`/api/v1/profile/addresses/${ADDRESS_ID}/default`).set(auth).expect(200);

      expect(res.body).toEqual({ data: { id: ADDRESS_ID, isDefault: true } });
      expect(addresses.remove).toHaveBeenCalledWith(USER, ADDRESS_ID);
    });
  });
});
