import { isUuid } from '@lib/shared';

import {
  BUCKET_POLICY,
  DEFAULT_LOGO_URL_TTL_SECONDS,
  MAX_PRESIGN_TTL_SECONDS,
  PRESIGN_TTL_SECONDS,
  clampPresignTtl,
  contentTypeForExtension,
  kycDocumentObjectKey,
  logoObjectKey,
  logoUrlTtlFromEnv,
  parseObjectKey,
  productImageObjectKey,
} from './object-policy';

const U1 = '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b';
const U2 = '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c';

describe('presign TTL policy', () => {
  it('should match development-flow section 9', () => {
    expect(PRESIGN_TTL_SECONDS).toEqual({ productImages: 3600, kycDocuments: 900, userAssets: 3600 });
    expect(DEFAULT_LOGO_URL_TTL_SECONDS).toBe(604800);
  });

  it('should clamp to the given maximum and fall back on unusable input', () => {
    expect(clampPresignTtl(10_000_000)).toBe(MAX_PRESIGN_TTL_SECONDS);
    expect(clampPresignTtl(10_000, 900)).toBe(900);
    expect(clampPresignTtl(60, 900)).toBe(60);
    expect(clampPresignTtl(0, 900)).toBe(900);
    expect(clampPresignTtl(Number.NaN, 3600, 900)).toBe(900);
  });

  it('should default LOGO_URL_TTL_SECONDS to 604800 and clamp larger values', () => {
    expect(logoUrlTtlFromEnv({})).toBe(604800);
    expect(logoUrlTtlFromEnv({ LOGO_URL_TTL_SECONDS: '999999999' })).toBe(604800);
    expect(logoUrlTtlFromEnv({ LOGO_URL_TTL_SECONDS: '3600' })).toBe(3600);
    expect(logoUrlTtlFromEnv({ LOGO_URL_TTL_SECONDS: 'abc' })).toBe(604800);
  });
});

describe('bucket policy', () => {
  it('should allow no svg or html anywhere and cap sizes', () => {
    for (const p of Object.values(BUCKET_POLICY)) {
      expect(p.extensions).not.toEqual(expect.arrayContaining(['svg']));
      expect(p.extensions).not.toEqual(expect.arrayContaining(['html']));
    }
    expect(BUCKET_POLICY.productImages.extensions).toEqual(['jpg', 'jpeg', 'png', 'webp']);
    expect(BUCKET_POLICY.kycDocuments.extensions).toEqual(['pdf', 'jpg', 'jpeg', 'png']);
    expect(BUCKET_POLICY.userAssets.extensions).toEqual(['png', 'jpg', 'jpeg', 'webp']);
    expect(BUCKET_POLICY.kycDocuments.maxBytes).toBe(10 * 1024 * 1024);
    expect(BUCKET_POLICY.productImages.maxBytes).toBe(5 * 1024 * 1024);
    expect(contentTypeForExtension('svg')).toBeUndefined();
  });
});

describe('object key helpers', () => {
  it('should build logos/{userId}/{uuid}.{ext} with a server-generated UUIDv7', () => {
    const key = logoObjectKey(U1, '.PNG');
    const [dir, user, file = ''] = key.split('/');
    expect([dir, user]).toEqual(['logos', U1]);
    expect(file.endsWith('.png')).toBe(true);
    expect(isUuid(file.slice(0, -4))).toBe(true);
    expect(file.charAt(14)).toBe('7');
  });

  it('should build product and KYC keys and honour an injected id', () => {
    expect(productImageObjectKey(U1, 'webp', U2)).toBe(`products/${U1}/${U2}.webp`);
    expect(kycDocumentObjectKey(U1, 'pdf', U2)).toBe(`kyc/${U1}/${U2}.pdf`);
    expect(logoObjectKey(U1, 'jpg')).not.toBe(logoObjectKey(U1, 'jpg'));
  });

  it('should enforce the per-bucket extension allowlist', () => {
    expect(() => logoObjectKey(U1, 'pdf')).toThrow(RangeError);
    expect(() => productImageObjectKey(U1, 'pdf')).toThrow(RangeError);
    expect(() => kycDocumentObjectKey(U1, 'webp')).toThrow(RangeError);
    for (const bad of ['', 'svg', 'html', 'p/ng', '../x', 'png;']) {
      expect(() => logoObjectKey(U1, bad)).toThrow(RangeError);
    }
  });

  it('should reject a non-UUID owner or id segment', () => {
    for (const bad of ['user-1', '../x', 'a/b', '%2F', '']) {
      expect(() => logoObjectKey(bad, 'png')).toThrow(RangeError);
      expect(() => productImageObjectKey(U1, 'png', bad)).toThrow(RangeError);
    }
  });
});

describe('parseObjectKey', () => {
  it('should accept the bucket shape only', () => {
    expect(parseObjectKey('userAssets', `logos/${U1}/${U2}.png`)).toEqual({ ext: 'png' });
    expect(parseObjectKey('productImages', `products/${U1}/${U2}.jpg`)).toEqual({ ext: 'jpg' });
    expect(parseObjectKey('kycDocuments', `kyc/${U1}/${U2}.pdf`)).toEqual({ ext: 'pdf' });
  });

  it.each([
    `products/${U1}/${U2}.png`,
    `logos/${U1}/${U2}.pdf`,
    `logos/${U1}/${U2}.svg`,
    `logos/${U1}/../${U2}.png`,
    `logos/..%2F${U1}/${U2}.png`,
    `logos/${U1}%2F${U2}.png`,
    `logos/${U1}/${U2}/x.png`,
    `/logos/${U1}/${U2}.png`,
    `logos/x/${U2}.png`,
    `logos/${U1}/x.png`,
    `logos/${U1}/${U2}`,
    '',
  ])('should reject %s for user-assets', (key) => {
    expect(parseObjectKey('userAssets', key)).toBeUndefined();
  });
});
