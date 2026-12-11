/**
 * Runs against the REAL local MinIO from docker-compose, not a testcontainer: bucket policy is what minio-init
 * sets, and that is what this proves.
 *
 * Opt-in with MINIO_INTEGRATION=1 (skipped otherwise, so a default `test:integration` without MinIO stays green).
 * Once opted in, missing MINIO_ENDPOINT / MINIO_PUBLIC_ENDPOINT / MINIO_ACCESS_KEY / MINIO_SECRET_KEY FAILS the suite.
 * Start it with `docker compose up -d minio && docker compose run --rm minio-init`, then e.g.
 * `set -a; . apps/api/.env; set +a; MINIO_ENDPOINT=localhost:9000 MINIO_INTEGRATION=1 JEST_INTEGRATION=1 jest ...`.
 */
import { PutBucketPolicyCommand, S3Client } from '@aws-sdk/client-s3';

import { ObjectStorageError, kycDocumentObjectKey, logoObjectKey, productImageObjectKey } from '@lib/contracts';
import { uuidv7 } from '@lib/shared';

import { MinioObjectStorage } from './minio-object-storage';
import { minioOptionsFromEnv } from './minio-options';

const optedIn = process.env.MINIO_INTEGRATION === '1';
const describeIf = optedIn ? describe : describe.skip;

// A 1x1 PNG, so the stored bytes are a genuine allowed image.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

describeIf('MinioObjectStorage against local MinIO', () => {
  it('should be configured (opted in without MinIO env is a failure, not a skip)', () => {
    for (const name of ['MINIO_ENDPOINT', 'MINIO_PUBLIC_ENDPOINT', 'MINIO_ACCESS_KEY', 'MINIO_SECRET_KEY']) {
      expect(process.env[name]).toBeTruthy();
    }
  });

  // Built in beforeAll, never while the describe block is being collected: a default `nx run-many -t test:integration`
  // (no MinIO, no opt-in) must skip this suite, and a missing env var must fail a test, not the whole file at load.
  const owner = uuidv7();
  const keys = {
    productImages: productImageObjectKey(owner, 'png'),
    kycDocuments: kycDocumentObjectKey(owner, 'png'),
    userAssets: logoObjectKey(owner, 'png'),
  } as const;
  const names = Object.keys(keys) as (keyof typeof keys)[];
  let options: ReturnType<typeof minioOptionsFromEnv>;
  let storage: MinioObjectStorage;
  let base: string;
  const direct = (bucket: keyof typeof keys): string => `${base}/${options.buckets[bucket]}/${keys[bucket]}`;

  beforeAll(async () => {
    options = minioOptionsFromEnv(process.env);
    storage = new MinioObjectStorage(options);
    base = /^https?:\/\//.test(options.endpoint) ? options.endpoint.replace(/\/$/, '') : `http://${options.endpoint}`;
    for (const bucket of names) await storage.put(bucket, keys[bucket], PNG, 'image/png');
  });

  afterAll(async () => {
    if (!storage) return;
    for (const bucket of names) await storage.delete(bucket, keys[bucket]);
  });

  it('should put, stat, get, stream and delete through the in-network endpoint', async () => {
    const key = productImageObjectKey(owner, 'png');
    await storage.put('productImages', key, PNG, 'image/png');

    const stat = await storage.stat('productImages', key);
    expect(stat.size).toBe(PNG.length);
    expect(stat.contentType).toBe('image/png');
    expect((await storage.get('productImages', key)).equals(PNG)).toBe(true);
    const chunks: Buffer[] = [];
    for await (const c of await storage.getStream('productImages', key)) chunks.push(Buffer.from(c as Uint8Array));
    expect(Buffer.concat(chunks).equals(PNG)).toBe(true);

    await storage.delete('productImages', key);
    await expect(storage.stat('productImages', key)).rejects.toMatchObject({ reason: 'not_found' });
    await expect(storage.delete('productImages', key)).resolves.toBeUndefined();
    await expect(storage.get('productImages', key)).rejects.toBeInstanceOf(ObjectStorageError);
  });

  it('should serve a product-images object to an anonymous GET', async () => {
    const res = await fetch(direct('productImages'));

    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it('should not let an anonymous caller list product-images', async () => {
    const res = await fetch(`${base}/${options.buckets.productImages}/?list-type=2`);

    expect([401, 403]).toContain(res.status);
  });

  it.each(['kycDocuments', 'userAssets'] as const)('should deny an anonymous GET of a %s object', async (bucket) => {
    const res = await fetch(direct(bucket));

    expect([401, 403]).toContain(res.status);
    expect(await res.text()).toContain('AccessDenied');
  });

  it('should serve a presigned user-assets GET whose host is the public endpoint', async () => {
    const signed = await storage.presignGet('userAssets', keys.userAssets);

    expect(new URL(signed).origin).toBe(new URL(options.publicEndpoint).origin);
    const res = await fetch(signed);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it('should serve a presigned kyc-documents GET with the 15 minute TTL', async () => {
    const signed = await storage.presignGet('kycDocuments', keys.kycDocuments);

    expect(new URL(signed).searchParams.get('X-Amz-Expires')).toBe('900');
    expect((await fetch(signed)).status).toBe(200);
  });

  it('should serve the 7 day email logo URL', async () => {
    const signed = await storage.presignLogoForEmail(keys.userAssets);

    expect(new URL(signed).searchParams.get('X-Amz-Expires')).toBe('604800');
    expect((await fetch(signed)).status).toBe(200);
  });

  it('should deny the app account any bucket policy change (least privilege)', async () => {
    const client = new S3Client({
      endpoint: base,
      region: options.region ?? 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: options.accessKey, secretAccessKey: options.secretKey },
    });
    const policy = JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: `arn:aws:s3:::${options.buckets.kycDocuments}/*` }] });

    await expect(client.send(new PutBucketPolicyCommand({ Bucket: options.buckets.kycDocuments, Policy: policy }))).rejects.toMatchObject({ name: 'AccessDenied' });
  });
});
