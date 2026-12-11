import { isUuid, uuidv7 } from '@lib/shared';

import type { StorageBucket } from './object-storage';

/** SigV4 caps a presigned URL at 7 days. Only the named email-logo method may use more than a bucket's own cap. */
export const MAX_PRESIGN_TTL_SECONDS = 604_800;

/** Default for `LOGO_URL_TTL_SECONDS`, the ET-01 email logo (ADR-0023). */
export const DEFAULT_LOGO_URL_TTL_SECONDS = MAX_PRESIGN_TTL_SECONDS;

const MIB = 1024 * 1024;

export interface BucketPolicy {
  /** First key segment: keys are `<prefix>/<uuid>/<uuid>.<ext>`. */
  readonly prefix: string;
  readonly extensions: readonly string[];
  /** Per-object size cap enforced at put. */
  readonly maxBytes: number;
  /** Default AND maximum presigned GET TTL for this bucket. */
  readonly maxTtlSeconds: number;
  /** `inline` only for browser-safe images; documents are always downloaded. */
  readonly disposition: 'inline' | 'attachment';
}

/** Per-bucket rules (development-flow 9). No svg or html anywhere: they execute script when served inline. */
export const BUCKET_POLICY: Readonly<Record<StorageBucket, BucketPolicy>> = {
  productImages: { prefix: 'products', extensions: ['jpg', 'jpeg', 'png', 'webp'], maxBytes: 5 * MIB, maxTtlSeconds: 3_600, disposition: 'inline' },
  kycDocuments: { prefix: 'kyc', extensions: ['pdf', 'jpg', 'jpeg', 'png'], maxBytes: 10 * MIB, maxTtlSeconds: 900, disposition: 'attachment' },
  userAssets: { prefix: 'logos', extensions: ['png', 'jpg', 'jpeg', 'webp'], maxBytes: 5 * MIB, maxTtlSeconds: 3_600, disposition: 'inline' },
};

/** Presigned GET TTLs by bucket: the default and the cap. `userAssets` is the profile-response TTL. */
export const PRESIGN_TTL_SECONDS: Readonly<Record<StorageBucket, number>> = {
  productImages: BUCKET_POLICY.productImages.maxTtlSeconds,
  kycDocuments: BUCKET_POLICY.kycDocuments.maxTtlSeconds,
  userAssets: BUCKET_POLICY.userAssets.maxTtlSeconds,
};

const CONTENT_TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  pdf: 'application/pdf',
};

/** The one content type an extension may be stored with, or undefined when the extension is not an allowed type. */
export function contentTypeForExtension(ext: string): string | undefined {
  return CONTENT_TYPE_BY_EXTENSION[ext];
}

/**
 * Clamp a requested TTL into [1, max]. Non-finite or non-positive input falls back to `fallback`
 * (itself capped at `max`). `max` defaults to the SigV4 ceiling; buckets pass their own cap.
 */
export function clampPresignTtl(requested: number, max: number = MAX_PRESIGN_TTL_SECONDS, fallback: number = max): number {
  const n = Number.isFinite(requested) && requested >= 1 ? Math.floor(requested) : fallback;
  return Math.min(n, max);
}

/** `LOGO_URL_TTL_SECONDS` for the ET-01 email logo: default 604800, clamped to the SigV4 maximum (ADR-0023). */
export function logoUrlTtlFromEnv(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env.LOGO_URL_TTL_SECONDS;
  return clampPresignTtl(raw === undefined || raw === '' ? DEFAULT_LOGO_URL_TTL_SECONDS : Number(raw));
}

function normalizeExtension(bucket: StorageBucket, ext: string): string {
  const e = ext.replace(/^\./, '').toLowerCase();
  if (!BUCKET_POLICY[bucket].extensions.includes(e)) throw new RangeError('Extension not allowed for this bucket');
  return e;
}

function buildKey(bucket: StorageBucket, ownerId: string, ext: string, id: string): string {
  if (!isUuid(ownerId) || !isUuid(id)) throw new RangeError('Key ids must be UUIDs');
  return `${BUCKET_POLICY[bucket].prefix}/${ownerId}/${id}.${normalizeExtension(bucket, ext)}`;
}

/** Keys carry a server-generated UUIDv7 name; the client filename never reaches a key (development-flow 9). */
export function logoObjectKey(userId: string, ext: string, id: string = uuidv7()): string {
  return buildKey('userAssets', userId, ext, id);
}

export function productImageObjectKey(productId: string, ext: string, id: string = uuidv7()): string {
  return buildKey('productImages', productId, ext, id);
}

/** KYC documents are grouped per seller: `kyc/{sellerId}/{uuid}.{ext}`. */
export function kycDocumentObjectKey(sellerId: string, ext: string, id: string = uuidv7()): string {
  return buildKey('kycDocuments', sellerId, ext, id);
}

/** Parses `<prefix>/<uuid>/<uuid>.<ext>` for the bucket; returns the extension, or undefined if the key has any other shape. */
export function parseObjectKey(bucket: StorageBucket, key: string): { ext: string } | undefined {
  const policy = BUCKET_POLICY[bucket];
  const parts = key.split('/');
  if (parts.length !== 3 || parts[0] !== policy.prefix || !isUuid(parts[1])) return undefined;
  const dot = (parts[2] ?? '').lastIndexOf('.');
  if (dot < 0) return undefined;
  const name = (parts[2] ?? '').slice(0, dot);
  const ext = (parts[2] ?? '').slice(dot + 1);
  if (!isUuid(name) || !policy.extensions.includes(ext)) return undefined;
  return { ext };
}
