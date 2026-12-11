import type { Readable } from 'node:stream';

import { AppError } from '@lib/shared';

/** The three V1 buckets by role. The adapter maps a role to the configured bucket name (`MINIO_*_BUCKET`). */
export type StorageBucket = 'productImages' | 'kycDocuments' | 'userAssets';

export interface ObjectStat {
  size: number;
  contentType: string | undefined;
  etag: string | undefined;
  lastModified: Date | undefined;
}

/**
 * Object storage port (MinIO today). Callers pass an object KEY, never a URL: URLs are minted at read time
 * with `presignGet` and are never stored (development-flow 9, ADR-0023).
 */
export interface ObjectStorage {
  /** Rejects with `ObjectStorageError`. */
  /** Validates key shape, extension, content type and size for the bucket (`invalid_argument` otherwise). */
  put(bucket: StorageBucket, key: string, body: Buffer, contentType: string): Promise<void>;
  /** Rejects with `ObjectStorageError` (`not_found` when the key does not exist). */
  get(bucket: StorageBucket, key: string): Promise<Buffer>;
  /** Streams the object; the caller must consume or destroy the stream. Same errors as `get`. */
  getStream(bucket: StorageBucket, key: string): Promise<Readable>;
  /** Idempotent: deleting a missing key succeeds. */
  delete(bucket: StorageBucket, key: string): Promise<void>;
  /** Rejects with `ObjectStorageError` (`not_found` when the key does not exist). */
  stat(bucket: StorageBucket, key: string): Promise<ObjectStat>;
  /**
   * A presigned GET URL whose host is the PUBLIC endpoint (never the in-network one). `ttlSeconds` defaults to,
   * and is capped at, the bucket's TTL (product images 3600, KYC 900, user assets 3600). Local signing: no network call.
   */
  presignGet(bucket: StorageBucket, key: string, ttlSeconds?: number): Promise<string>;
  /**
   * The ET-01 email logo: a `logos/<uuid>/<uuid>.<ext>` key in user-assets, signed for up to 7 days (default
   * `DEFAULT_LOGO_URL_TTL_SECONDS`, clamped to the SigV4 maximum). The only path allowed to exceed a bucket's cap.
   */
  presignLogoForEmail(key: string, ttlSeconds?: number): Promise<string>;
}

export const OBJECT_STORAGE = Symbol('ObjectStorage');

/** `reason` is a short machine tag; the message never carries a URL, key material or credentials. */
export type ObjectStorageErrorReason = 'not_found' | 'access_denied' | 'invalid_argument' | 'unavailable';

export class ObjectStorageError extends AppError {
  readonly code = 'OBJECT_STORAGE_ERROR';

  readonly reason: ObjectStorageErrorReason;

  constructor(reason: ObjectStorageErrorReason, cause?: unknown) {
    super(`Object storage failed: ${reason}`, { reason });
    this.reason = reason;
    if (cause !== undefined) this.cause = cause;
  }
}
