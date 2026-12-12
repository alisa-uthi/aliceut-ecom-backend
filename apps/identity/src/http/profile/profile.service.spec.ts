import { BadRequestException } from '@nestjs/common';
import sharp from 'sharp';

import { ObjectStorageError } from '@lib/contracts';
import { ServiceBusyError, ServiceUnavailableError, TooManyRequestsError, UnauthorizedError, UnprocessableError } from '@lib/shared';

import * as processor from './logo-processor';
import { ProfileService } from './profile.service';
import type { ProfileRecord } from '../../domain/profile';
import { SemaphoreQueueFullError } from '../../domain/semaphore';

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const USER = '019b1000-0000-7000-8000-000000000001';
const KEY = `logos/${USER}/019b1000-0000-7000-8000-0000000000b1.png`;
const NOW = new Date('2026-01-01T00:00:00Z');
const profile = (over: Partial<ProfileRecord> = {}): ProfileRecord => ({
  id: USER, email: 'a@example.com', fullName: 'Ada', roles: ['BUYER'], emailVerified: true, accountType: 'B2B', status: 'ACTIVE', preferredCurrency: null, businessName: 'Acme', businessLogoStorageKey: null, ...over,
});
const png = (): Promise<Buffer> => sharp({ create: { width: 20, height: 20, channels: 3, background: '#123456' } }).png().toBuffer();

function build() {
  const repo = { findProfile: jest.fn(), updateProfile: jest.fn(), swapLogoKey: jest.fn() };
  const storage = { put: jest.fn().mockResolvedValue(undefined), delete: jest.fn().mockResolvedValue(undefined), presignGet: jest.fn().mockResolvedValue('https://files.example.test/signed') };
  const sellers = { findByUserId: jest.fn().mockResolvedValue(null) };
  const limiter = { consume: jest.fn().mockResolvedValue({ allowed: true, limit: 10, remaining: 9, retryAfterSeconds: 60 }), release: jest.fn().mockResolvedValue(undefined) };
  const service = new ProfileService(repo as never, storage as never, sellers, limiter as never, () => NOW);
  return { service, repo, storage, sellers, limiter };
}

describe('ProfileService.getProfile', () => {
  it('should map a B2B row with a presigned logo URL and no stored URL', async () => {
    const { service, repo, storage } = build();
    repo.findProfile.mockResolvedValue(profile({ businessLogoStorageKey: KEY }));

    const dto = await service.getProfile(USER);

    expect(dto).toEqual({ id: USER, email: 'a@example.com', fullName: 'Ada', roles: ['BUYER'], emailVerified: true, accountType: 'B2B', sellerKycStatus: null, sellerSuspensionStatus: null, preferredCurrency: null, businessName: 'Acme', businessLogoUrl: 'https://files.example.test/signed' });
    expect(storage.presignGet).toHaveBeenCalledWith('userAssets', KEY);
  });

  it('should hide business fields and never presign for a B2C account, even if the row carries them', async () => {
    const { service, repo, storage } = build();
    repo.findProfile.mockResolvedValue(profile({ accountType: 'B2C', businessName: 'Stale', businessLogoStorageKey: KEY }));

    await expect(service.getProfile(USER)).resolves.toMatchObject({ accountType: 'B2C', businessName: null, businessLogoUrl: null });
    expect(storage.presignGet).not.toHaveBeenCalled();
  });

  it('should return a null logo URL, not fail, when presigning throws', async () => {
    const { service, repo, storage } = build();
    repo.findProfile.mockResolvedValue(profile({ businessLogoStorageKey: KEY }));
    storage.presignGet.mockRejectedValue(new ObjectStorageError('unavailable'));

    await expect(service.getProfile(USER)).resolves.toMatchObject({ businessLogoUrl: null });
  });

  it('should mirror the seller standing claims for a seller and read the port only for one', async () => {
    const { service, repo, sellers } = build();
    repo.findProfile.mockResolvedValue(profile({ roles: ['BUYER', 'SELLER'] }));
    sellers.findByUserId.mockResolvedValue({ kycStatus: 'APPROVED', suspensionStatus: 'SUSPENDED' });

    await expect(service.getProfile(USER)).resolves.toMatchObject({ sellerKycStatus: 'APPROVED', sellerSuspensionStatus: 'SUSPENDED' });
    sellers.findByUserId.mockClear();
    repo.findProfile.mockResolvedValue(profile());
    await service.getProfile(USER);
    expect(sellers.findByUserId).not.toHaveBeenCalled();
  });

  it('should answer 401 when the account no longer exists', async () => {
    const { service, repo } = build();
    repo.findProfile.mockResolvedValue(null);

    await expect(service.getProfile(USER)).rejects.toBeInstanceOf(UnauthorizedError);
  });
});

describe('ProfileService.updateProfile', () => {
  it('should pass only the supplied fields, keeping an explicit null for the Auto currency', async () => {
    const { service, repo } = build();
    repo.updateProfile.mockResolvedValue({ kind: 'UPDATED', profile: profile({ preferredCurrency: null }) });

    await service.updateProfile(USER, { preferredCurrency: null });

    expect(repo.updateProfile).toHaveBeenCalledWith(USER, { preferredCurrency: null }, NOW);
  });

  it('should answer 422 for a business field on a non-B2B account', async () => {
    const { service, repo } = build();
    repo.updateProfile.mockResolvedValue({ kind: 'NOT_B2B' });

    await expect(service.updateProfile(USER, { businessName: 'x' })).rejects.toEqual(expect.objectContaining({ message: 'Business fields require B2B account' }));
    await expect(service.updateProfile(USER, { businessName: 'x' })).rejects.toBeInstanceOf(UnprocessableError);
  });

  it('should answer 401 when the account vanished', async () => {
    const { service, repo } = build();
    repo.updateProfile.mockResolvedValue({ kind: 'NOT_FOUND' });

    await expect(service.updateProfile(USER, {})).rejects.toBeInstanceOf(UnauthorizedError);
  });
});

describe('ProfileService.uploadLogo', () => {
  it('should store a re-encoded image under a server-made logos/{userId}/ key, swap the key, delete the old object, and presign', async () => {
    const { service, repo, storage } = build();
    const oldKey = `logos/${USER}/019b1000-0000-7000-8000-0000000000b2.png`;
    repo.findProfile.mockResolvedValue(profile());
    repo.swapLogoKey.mockImplementation((_u: string, key: string) => {
      expect(storage.put).toHaveBeenCalledWith('userAssets', key, expect.any(Buffer), 'image/png'); // the new object exists BEFORE the row points at it
      expect(storage.delete).not.toHaveBeenCalled(); // and the old one is still there
      return Promise.resolve({ kind: 'SWAPPED', previousKey: oldKey });
    });

    const out = await service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/png' });

    const key = (storage.put.mock.calls[0] as [string, string])[1];
    expect(key).toMatch(new RegExp(`^logos/${USER}/[0-9a-f-]{36}\\.png$`));
    await flush();
    expect(storage.delete).toHaveBeenCalledWith('userAssets', oldKey);
    expect(storage.presignGet).toHaveBeenCalledWith('userAssets', key);
    expect(out).toEqual({ businessLogoUrl: 'https://files.example.test/signed' });
  });

  it('should refuse a non-B2B account with 422 before spending budget or touching storage', async () => {
    const { service, repo, storage, limiter } = build();
    repo.findProfile.mockResolvedValue(profile({ accountType: 'B2C' }));

    await expect(service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/png' })).rejects.toEqual(expect.objectContaining({ message: 'Business logo requires B2B account' }));
    expect(limiter.consume).not.toHaveBeenCalled();
    expect(storage.put).not.toHaveBeenCalled();
  });

  it.each([
    ['no file', undefined],
    ['an empty file', { buffer: Buffer.alloc(0), mimetype: 'image/png' }],
    ['an SVG with an image Content-Type', { buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), mimetype: 'image/png' }],
    ['HTML', { buffer: Buffer.from('<html></html>'), mimetype: 'image/jpeg' }],
    ['a file over 2 MB', { buffer: Buffer.alloc(2 * 1024 * 1024 + 1, 1), mimetype: 'image/png' }],
    ['a signature with a body that does not decode', { buffer: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]), mimetype: 'image/png' }],
  ])('should answer 400 and store nothing for %s', async (_name, file) => {
    const { service, repo, storage } = build();
    repo.findProfile.mockResolvedValue(profile());

    await expect(service.uploadLogo(USER, file)).rejects.toBeInstanceOf(BadRequestException);
    expect(storage.put).not.toHaveBeenCalled();
    expect(repo.swapLogoKey).not.toHaveBeenCalled();
  });

  it('should refuse a real PNG declared as another type (no re-labelling)', async () => {
    const { service, repo, storage } = build();
    repo.findProfile.mockResolvedValue(profile());

    await expect(service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/jpeg' })).rejects.toBeInstanceOf(BadRequestException);
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('should answer 429 when the per-user upload budget is spent, and 503 when the limiter is down', async () => {
    const { service, repo, limiter } = build();
    repo.findProfile.mockResolvedValue(profile());
    limiter.consume.mockResolvedValueOnce({ allowed: false, limit: 10, remaining: 0, retryAfterSeconds: 99 });
    await expect(service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/png' })).rejects.toBeInstanceOf(TooManyRequestsError);

    limiter.consume.mockRejectedValueOnce(new Error('redis down'));
    await expect(service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/png' })).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  it('should answer 503 and change nothing when the put fails', async () => {
    const { service, repo, storage } = build();
    repo.findProfile.mockResolvedValue(profile());
    storage.put.mockRejectedValue(new ObjectStorageError('unavailable'));

    await expect(service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/png' })).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(repo.swapLogoKey).not.toHaveBeenCalled();
  });

  it.each([
    ['a constraint violation', { code: '23505' }],
    ['a lock timeout', { driverError: { code: '55P03' } }],
    ['a deadlock victim', { code: '40P01' }],
  ])('should delete the NEW object when the swap fails before commit (%s)', async (_name, failure) => {
    const { service, repo, storage } = build();
    repo.findProfile.mockResolvedValue(profile());
    repo.swapLogoKey.mockRejectedValue(Object.assign(new Error('x'), failure));

    await expect(service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/png' })).rejects.toThrow('x');
    const key = (storage.put.mock.calls[0] as [string, string])[1];
    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect(storage.delete).toHaveBeenCalledWith('userAssets', key);
  });

  it.each([['a reset connection', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })], ['a plain error', new Error('db down')]])(
    'should LEAVE the new object (the commit may have succeeded) when the swap fails ambiguously: %s',
    async (_name, failure) => {
      const { service, repo, storage } = build();
      repo.findProfile.mockResolvedValue(profile());
      repo.swapLogoKey.mockRejectedValue(failure);

      await expect(service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/png' })).rejects.toBe(failure);
      expect(storage.delete).not.toHaveBeenCalled();
    },
  );

  it('should NOT delete a previous key that is outside this user\'s prefix, and log only a fixed message', async () => {
    const { service, repo, storage } = build();
    const error = jest.spyOn((service as unknown as { logger: { error: () => void } }).logger, 'error').mockImplementation(() => undefined);
    repo.findProfile.mockResolvedValue(profile());
    repo.swapLogoKey.mockResolvedValue({ kind: 'SWAPPED', previousKey: 'logos/019b1000-0000-7000-8000-0000000000ee/019b1000-0000-7000-8000-0000000000b2.png' });

    await service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/png' });
    await flush();

    expect(storage.delete).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('Logo delete skipped: stored key is outside the user prefix');
  });

  it('should not make the response wait for the old-object delete', async () => {
    const { service, repo, storage } = build();
    repo.findProfile.mockResolvedValue(profile());
    repo.swapLogoKey.mockResolvedValue({ kind: 'SWAPPED', previousKey: KEY });
    storage.delete.mockReturnValue(new Promise(() => undefined)); // never settles

    await expect(service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/png' })).resolves.toHaveProperty('businessLogoUrl');
  });

  it('should delete the new object and answer 422 when the account stopped being B2B between the check and the lock', async () => {
    const { service, repo, storage } = build();
    repo.findProfile.mockResolvedValue(profile());
    repo.swapLogoKey.mockResolvedValue({ kind: 'NOT_B2B' });

    await expect(service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/png' })).rejects.toBeInstanceOf(UnprocessableError);
    expect(storage.delete).toHaveBeenCalledTimes(1);
  });

  it('should still succeed when deleting the previous object fails, logging only the error class', async () => {
    const { service, repo, storage } = build();
    const warn = jest.spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
    repo.findProfile.mockResolvedValue(profile());
    repo.swapLogoKey.mockResolvedValue({ kind: 'SWAPPED', previousKey: KEY });
    storage.delete.mockRejectedValue(new ObjectStorageError('unavailable', new Error(`secret ${KEY} https://minio:9000/x`)));

    await expect(service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/png' })).resolves.toHaveProperty('businessLogoUrl');
    await flush();
    expect(warn).toHaveBeenCalledWith('Logo delete failed: ObjectStorageError:unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('minio');
  });

  it('should answer 503 when presigning fails after the swap (the key is saved; a reload recovers)', async () => {
    const { service, repo, storage } = build();
    repo.findProfile.mockResolvedValue(profile());
    repo.swapLogoKey.mockResolvedValue({ kind: 'SWAPPED', previousKey: null });
    storage.presignGet.mockRejectedValue(new ObjectStorageError('unavailable'));

    await expect(service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/png' })).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  it('should answer 503 + Retry-After when the image lane queue is full', async () => {
    const { service, repo, limiter } = build();
    repo.findProfile.mockResolvedValue(profile());
    (service as unknown as { imageLane: { run: () => Promise<never> } }).imageLane = {
      run: () => Promise.reject(new SemaphoreQueueFullError()),
    };

    await expect(service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/png' })).rejects.toBeInstanceOf(ServiceBusyError);
    expect(limiter.release).toHaveBeenCalledWith(`rl:profile-logo:user:${USER}`);
  });

  it('should answer 503, release the budget and log only the class when image processing is unavailable (sharp failed to load)', async () => {
    const { service, repo, storage, limiter } = build();
    const error = jest.spyOn((service as unknown as { logger: { error: () => void } }).logger, 'error').mockImplementation(() => undefined);
    repo.findProfile.mockResolvedValue(profile());
    jest.spyOn(processor, 'processLogo').mockRejectedValueOnce(new processor.ImageProcessingUnavailableError('Error'));

    await expect(service.uploadLogo(USER, { buffer: await png(), mimetype: 'image/png' })).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(limiter.release).toHaveBeenCalled();
    expect(storage.put).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('Logo processing unavailable: Error');
  });
});
