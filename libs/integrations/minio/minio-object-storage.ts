import type { Readable } from 'node:stream';

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Inject, Injectable } from '@nestjs/common';

import {
  BUCKET_POLICY,
  DEFAULT_LOGO_URL_TTL_SECONDS,
  OBJECT_STORAGE,
  ObjectStorageError,
  PRESIGN_TTL_SECONDS,
  clampPresignTtl,
  contentTypeForExtension,
  parseObjectKey,
  type ObjectStat,
  type ObjectStorage,
  type ObjectStorageErrorReason,
  type StorageBucket,
} from '@lib/contracts';

/** What the adapter needs, bound by the host app so this lib reads no env itself. */
export interface MinioOptions {
  /** In-network endpoint for put/get/delete/stat, e.g. `http://minio:9000`. A bare `host` gets `http://`. */
  endpoint: string;
  /** Endpoint a browser or mail client can reach; presigned URLs are signed for this host (ADR-0023). */
  publicEndpoint: string;
  accessKey: string;
  secretKey: string;
  buckets: Readonly<Record<StorageBucket, string>>;
  /** Pinned so presigning never asks the server for the bucket region. Default `us-east-1`. */
  region?: string;
}

export const MINIO_OPTIONS = Symbol('MinioOptions');
export { OBJECT_STORAGE };

const DEFAULT_REGION = 'us-east-1';

function withScheme(endpoint: string): string {
  return /^https?:\/\//i.test(endpoint) ? endpoint : `http://${endpoint}`;
}

function toReason(error: unknown): ObjectStorageErrorReason {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  const status = e?.$metadata?.httpStatusCode;
  // A missing bucket is a deployment fault, not a missing object: only key-level misses are `not_found`.
  if (e?.name === 'NoSuchBucket') return 'unavailable';
  if (e?.name === 'NoSuchKey' || e?.name === 'NotFound' || status === 404) return 'not_found';
  if (e?.name === 'AccessDenied' || status === 403 || status === 401) return 'access_denied';
  if (status === 408 || status === 429 || (status !== undefined && status >= 500)) return 'unavailable';
  if (status !== undefined && status >= 400 && status < 500) return 'invalid_argument';
  return 'unavailable';
}

function wrap(error: unknown): ObjectStorageError {
  return error instanceof ObjectStorageError ? error : new ObjectStorageError(toReason(error), error);
}

function invalid(): ObjectStorageError {
  return new ObjectStorageError('invalid_argument');
}

/**
 * MinIO through the S3 API. Two clients: `internal` talks to MinIO on the compose network; `signer` is built for
 * the public endpoint and is used only to presign, which is local computation (the region is pinned), so the
 * public host never has to be reachable from the server and `minio:9000` can never leak into a URL.
 */
@Injectable()
export class MinioObjectStorage implements ObjectStorage {
  private readonly internal: S3Client;

  private readonly signer: S3Client;

  constructor(@Inject(MINIO_OPTIONS) private readonly options: MinioOptions) {
    const region = options.region ?? DEFAULT_REGION;
    const credentials = { accessKeyId: options.accessKey, secretAccessKey: options.secretKey };
    const common = {
      region,
      credentials,
      forcePathStyle: true,
      maxAttempts: 3,
      requestHandler: { connectionTimeout: 2000, requestTimeout: 30_000 },
    };
    // WHEN_REQUIRED: no CRC32 trailer on every put/get; MinIO does not need it and it costs CPU on large bodies.
    this.internal = new S3Client({ ...common, endpoint: withScheme(options.endpoint), requestChecksumCalculation: 'WHEN_REQUIRED' });
    this.signer = new S3Client({ ...common, endpoint: withScheme(options.publicEndpoint) });
  }

  /**
   * Buffered put, capped by the bucket's size limit. A streamed put would need an explicit ContentLength
   * (S3 rejects a chunked body of unknown size), so callers with a stream must know the size first.
   */
  async put(bucket: StorageBucket, key: string, body: Buffer, contentType: string): Promise<void> {
    const policy = BUCKET_POLICY[bucket];
    const parsed = this.checkKey(bucket, key);
    const expected = contentTypeForExtension(parsed.ext);
    const normalized = contentType.split(';')[0]?.trim().toLowerCase();
    if (expected === undefined || normalized !== expected || body.length === 0 || body.length > policy.maxBytes) throw invalid();
    try {
      await this.internal.send(
        new PutObjectCommand({
          Bucket: this.bucket(bucket),
          Key: key,
          Body: body,
          ContentLength: body.length,
          ContentType: expected,
          ContentDisposition: policy.disposition,
          // Object metadata is stored and echoed back as x-amz-meta-*; nosniff itself must be set by the serving proxy.
          Metadata: { 'x-content-type-options': 'nosniff' },
        }),
      );
    } catch (error) {
      throw wrap(error);
    }
  }

  async get(bucket: StorageBucket, key: string): Promise<Buffer> {
    this.checkKey(bucket, key);
    try {
      const out = await this.internal.send(new GetObjectCommand({ Bucket: this.bucket(bucket), Key: key }));
      if (!out.Body) throw new ObjectStorageError('unavailable');
      const bytes = await out.Body.transformToByteArray();
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } catch (error) {
      throw wrap(error);
    }
  }

  async getStream(bucket: StorageBucket, key: string): Promise<Readable> {
    this.checkKey(bucket, key);
    try {
      const out = await this.internal.send(new GetObjectCommand({ Bucket: this.bucket(bucket), Key: key }));
      if (!out.Body) throw new ObjectStorageError('unavailable');
      return out.Body as Readable;
    } catch (error) {
      throw wrap(error);
    }
  }

  async delete(bucket: StorageBucket, key: string): Promise<void> {
    this.checkKey(bucket, key);
    try {
      await this.internal.send(new DeleteObjectCommand({ Bucket: this.bucket(bucket), Key: key }));
    } catch (error) {
      const mapped = wrap(error);
      // Idempotent on any backend: a missing key is already deleted.
      if (mapped.reason !== 'not_found') throw mapped;
    }
  }

  async stat(bucket: StorageBucket, key: string): Promise<ObjectStat> {
    this.checkKey(bucket, key);
    try {
      const out = await this.internal.send(new HeadObjectCommand({ Bucket: this.bucket(bucket), Key: key }));
      return { size: out.ContentLength ?? 0, contentType: out.ContentType, etag: out.ETag, lastModified: out.LastModified };
    } catch (error) {
      throw wrap(error);
    }
  }

  async presignGet(bucket: StorageBucket, key: string, ttlSeconds?: number): Promise<string> {
    this.checkKey(bucket, key);
    const cap = PRESIGN_TTL_SECONDS[bucket];
    return this.sign(bucket, key, clampPresignTtl(ttlSeconds ?? cap, cap));
  }

  async presignLogoForEmail(key: string, ttlSeconds: number = DEFAULT_LOGO_URL_TTL_SECONDS): Promise<string> {
    this.checkKey('userAssets', key);
    return this.sign('userAssets', key, clampPresignTtl(ttlSeconds, undefined, DEFAULT_LOGO_URL_TTL_SECONDS));
  }

  private async sign(bucket: StorageBucket, key: string, expiresIn: number): Promise<string> {
    try {
      return await getSignedUrl(this.signer, new GetObjectCommand({ Bucket: this.bucket(bucket), Key: key }), { expiresIn });
    } catch (error) {
      throw wrap(error);
    }
  }

  /** Keys must be `<prefix>/<uuid>/<uuid>.<ext>` for the bucket: no `/`, `..`, `%2F` or foreign shapes get through. */
  private checkKey(bucket: StorageBucket, key: string): { ext: string } {
    const parsed = parseObjectKey(bucket, key);
    if (!parsed) throw invalid();
    return parsed;
  }

  private bucket(role: StorageBucket): string {
    return this.options.buckets[role];
  }
}
