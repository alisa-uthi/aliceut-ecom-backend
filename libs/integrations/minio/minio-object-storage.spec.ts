import { ObjectStorageError } from '@lib/contracts';

import { MinioObjectStorage, type MinioOptions } from './minio-object-storage';
import { logoUrlTtlFromEnv, minioOptionsFromEnv } from './minio-options';

const U1 = '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b';
const U2 = '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c';
const LOGO = `logos/${U1}/${U2}.png`;
const PRODUCT = `products/${U1}/${U2}.jpg`;
const KYC = `kyc/${U1}/${U2}.pdf`;

const options: MinioOptions = {
  endpoint: 'http://minio:9000',
  // Unresolvable on purpose: signing must never need to reach it.
  publicEndpoint: 'https://files.invalid',
  accessKey: 'test-access',
  secretKey: 'test-secret-value',
  buckets: { productImages: 'product-images', kycDocuments: 'kyc-documents', userAssets: 'user-assets' },
};

type Clients = { internal: { send: jest.Mock }; signer: { send: jest.Mock } };
const clients = (s: MinioObjectStorage): Clients => s as unknown as Clients;
const expires = (url: string): string | null => new URL(url).searchParams.get('X-Amz-Expires');

describe('MinioObjectStorage presigning', () => {
  let storage: MinioObjectStorage;
  let internalSend: jest.SpyInstance;
  let signerSend: jest.SpyInstance;

  beforeEach(() => {
    storage = new MinioObjectStorage(options);
    internalSend = jest.spyOn(clients(storage).internal, 'send');
    signerSend = jest.spyOn(clients(storage).signer, 'send');
  });

  it('should sign for the public endpoint host, never the in-network one', async () => {
    const url = new URL(await storage.presignGet('userAssets', LOGO));

    expect(url.origin).toBe('https://files.invalid');
    expect(url.pathname).toBe(`/user-assets/${LOGO}`);
    expect(url.toString()).not.toContain('minio:9000');
    expect(url.searchParams.get('X-Amz-Signature')).toBeTruthy();
  });

  it('should sign locally: no request leaves either client', async () => {
    await storage.presignGet('kycDocuments', KYC);

    expect(signerSend).not.toHaveBeenCalled();
    expect(internalSend).not.toHaveBeenCalled();
  });

  it.each([
    ['productImages', PRODUCT, 3600],
    ['kycDocuments', KYC, 900],
    ['userAssets', LOGO, 3600],
  ] as const)('should default and cap the %s TTL at %i seconds', async (bucket, key, ttl) => {
    expect(expires(await storage.presignGet(bucket, key))).toBe(String(ttl));
    expect(expires(await storage.presignGet(bucket, key, 9_999_999))).toBe(String(ttl));
    expect(expires(await storage.presignGet(bucket, key, 120))).toBe('120');
  });

  it('should allow the 7 day TTL only through presignLogoForEmail', async () => {
    expect(expires(await storage.presignLogoForEmail(LOGO))).toBe('604800');
    expect(expires(await storage.presignLogoForEmail(LOGO, 99_999_999))).toBe('604800');
    expect(expires(await storage.presignLogoForEmail(LOGO, 86_400))).toBe('86400');
  });

  it('should reject a key of the wrong shape for presigning, including the email path', async () => {
    await expect(storage.presignLogoForEmail(KYC)).rejects.toMatchObject({ reason: 'invalid_argument' });
    await expect(storage.presignGet('userAssets', `logos/${U1}/..%2F${U2}.png`)).rejects.toMatchObject({ reason: 'invalid_argument' });
    await expect(storage.presignGet('kycDocuments', `logos/${U1}/${U2}.png`)).rejects.toMatchObject({ reason: 'invalid_argument' });
  });
});

describe('MinioObjectStorage put validation', () => {
  const png = Buffer.from('x');
  let storage: MinioObjectStorage;
  let send: jest.SpyInstance;

  beforeEach(() => {
    storage = new MinioObjectStorage(options);
    send = jest.spyOn(clients(storage).internal, 'send').mockResolvedValue({});
  });

  it('should store an allowed image with inline disposition and the normalized content type', async () => {
    await storage.put('userAssets', LOGO, png, 'IMAGE/PNG; charset=binary');

    const input = (send.mock.calls[0]?.[0] as { input: Record<string, unknown> }).input;
    expect(input).toMatchObject({ Bucket: 'user-assets', Key: LOGO, ContentType: 'image/png', ContentDisposition: 'inline', ContentLength: 1 });
  });

  it('should download KYC documents rather than render them', async () => {
    await storage.put('kycDocuments', KYC, png, 'application/pdf');

    expect((send.mock.calls[0]?.[0] as { input: Record<string, unknown> }).input).toMatchObject({ ContentDisposition: 'attachment' });
  });

  it.each([
    ['content type outside the allowlist', 'userAssets', LOGO, 'image/svg+xml'],
    ['text/html', 'userAssets', LOGO, 'text/html'],
    ['extension and content type mismatch', 'userAssets', LOGO, 'image/jpeg'],
    ['pdf in a logo bucket', 'userAssets', `logos/${U1}/${U2}.pdf`, 'application/pdf'],
    ['non-UUID key', 'userAssets', 'logos/u/a.png', 'image/png'],
  ] as const)('should reject %s', async (_n, bucket, key, type) => {
    await expect(storage.put(bucket, key, png, type)).rejects.toMatchObject({ reason: 'invalid_argument' });
    expect(send).not.toHaveBeenCalled();
  });

  it('should enforce the per-bucket size limits', async () => {
    await expect(storage.put('productImages', PRODUCT, Buffer.alloc(5 * 1024 * 1024 + 1), 'image/jpeg')).rejects.toMatchObject({ reason: 'invalid_argument' });
    await expect(storage.put('userAssets', LOGO, Buffer.alloc(5 * 1024 * 1024 + 1), 'image/png')).rejects.toMatchObject({ reason: 'invalid_argument' });
    await expect(storage.put('kycDocuments', KYC, Buffer.alloc(0), 'application/pdf')).rejects.toMatchObject({ reason: 'invalid_argument' });
    await expect(storage.put('kycDocuments', KYC, Buffer.alloc(10 * 1024 * 1024), 'application/pdf')).resolves.toBeUndefined();
    await expect(storage.put('kycDocuments', KYC, Buffer.alloc(10 * 1024 * 1024 + 1), 'application/pdf')).rejects.toMatchObject({ reason: 'invalid_argument' });
  });
});

describe('MinioObjectStorage reads and errors', () => {
  let storage: MinioObjectStorage;
  let send: jest.SpyInstance;

  beforeEach(() => {
    storage = new MinioObjectStorage(options);
    send = jest.spyOn(clients(storage).internal, 'send');
  });

  it('should return the object bytes without copying them', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    send.mockResolvedValue({ Body: { transformToByteArray: () => Promise.resolve(bytes) } });

    const buf = await storage.get('userAssets', LOGO);

    expect([...buf]).toEqual([1, 2, 3]);
    expect(buf.buffer).toBe(bytes.buffer);
  });

  it('should hand back the body as a stream', async () => {
    const body = { pipe: jest.fn() };
    send.mockResolvedValue({ Body: body });

    await expect(storage.getStream('userAssets', LOGO)).resolves.toBe(body);
  });

  it('should treat deleting a missing key as success', async () => {
    send.mockRejectedValue({ name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });

    await expect(storage.delete('userAssets', LOGO)).resolves.toBeUndefined();
  });

  it('should still surface other delete failures', async () => {
    send.mockRejectedValue({ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });

    await expect(storage.delete('userAssets', LOGO)).rejects.toMatchObject({ reason: 'access_denied' });
  });

  it.each([
    [{ name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } }, 'not_found'],
    [{ name: 'NotFound', $metadata: { httpStatusCode: 404 } }, 'not_found'],
    [{ name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } }, 'unavailable'],
    [{ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }, 'access_denied'],
    [{ name: 'InvalidArgument', $metadata: { httpStatusCode: 400 } }, 'invalid_argument'],
    [{ name: 'RequestTimeout', $metadata: { httpStatusCode: 408 } }, 'unavailable'],
    [{ name: 'SlowDown', $metadata: { httpStatusCode: 429 } }, 'unavailable'],
    [{ name: 'InternalError', $metadata: { httpStatusCode: 500 } }, 'unavailable'],
    [{ name: 'ServiceUnavailable', $metadata: { httpStatusCode: 503 } }, 'unavailable'],
    [{ name: 'TimeoutError' }, 'unavailable'],
  ])('should map %j to %s without leaking the cause into the message', async (raw, reason) => {
    send.mockRejectedValue(raw);

    const error = await storage.stat('productImages', PRODUCT).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ObjectStorageError);
    expect((error as ObjectStorageError).reason).toBe(reason);
    expect((error as ObjectStorageError).message).not.toContain(PRODUCT);
    expect((error as ObjectStorageError).message).not.toContain('minio');
  });

  it('should reject a malformed key on every read path before any request', async () => {
    const bad = 'logos/../x.png';
    await expect(storage.get('userAssets', bad)).rejects.toMatchObject({ reason: 'invalid_argument' });
    await expect(storage.getStream('userAssets', bad)).rejects.toMatchObject({ reason: 'invalid_argument' });
    await expect(storage.stat('userAssets', bad)).rejects.toMatchObject({ reason: 'invalid_argument' });
    await expect(storage.delete('userAssets', bad)).rejects.toMatchObject({ reason: 'invalid_argument' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('env helpers', () => {
  const env = { MINIO_ENDPOINT: 'minio:9000', MINIO_PUBLIC_ENDPOINT: 'https://files.example.test', MINIO_ACCESS_KEY: 'a', MINIO_SECRET_KEY: 's' };

  it('should default bucket names and region but never the public endpoint', () => {
    expect(minioOptionsFromEnv(env)).toMatchObject({
      publicEndpoint: 'https://files.example.test',
      region: 'us-east-1',
      buckets: { productImages: 'product-images', kycDocuments: 'kyc-documents', userAssets: 'user-assets' },
    });
    expect(() => minioOptionsFromEnv({ ...env, MINIO_PUBLIC_ENDPOINT: undefined })).toThrow('MINIO_PUBLIC_ENDPOINT is required');
  });

  it('should honour MINIO_REGION', () => {
    expect(minioOptionsFromEnv({ ...env, MINIO_REGION: 'eu-west-1' }).region).toBe('eu-west-1');
  });

  it('should require the endpoint and credentials', () => {
    expect(() => minioOptionsFromEnv({ ...env, MINIO_ACCESS_KEY: '' })).toThrow('MINIO_ACCESS_KEY is required');
  });

  it('should re-export the logo TTL helper from contracts', () => {
    expect(logoUrlTtlFromEnv({})).toBe(604800);
  });
});
