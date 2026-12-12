/**
 * TEST SUPPORT ONLY. An in-memory ObjectStorage that enforces the same key and policy rules as the MinIO adapter (the adapter's own
 * checks come from libs/contracts), so a suite that does not need a real MinIO still cannot store a key or type the real one would refuse.
 * Real MinIO runs are opt-in (MINIO_INTEGRATION=1); see identity-profile.integration.spec.ts.
 */
import type { Readable } from 'node:stream';
import { Readable as ReadableStream } from 'node:stream';

import { Module } from '@nestjs/common';

import {
  BUCKET_POLICY,
  OBJECT_STORAGE,
  ObjectStorageError,
  PRESIGN_TTL_SECONDS,
  clampPresignTtl,
  contentTypeForExtension,
  parseObjectKey,
  type ObjectStat,
  type ObjectStorage,
  type StorageBucket,
} from '@lib/contracts';

export class InMemoryObjectStorage implements ObjectStorage {
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();

  constructor(private readonly publicEndpoint = 'http://files.example.test:9000') {}

  private id(bucket: StorageBucket, key: string): string {
    return `${bucket}/${key}`;
  }

  private check(bucket: StorageBucket, key: string): { ext: string } {
    const parsed = parseObjectKey(bucket, key);
    if (!parsed) throw new ObjectStorageError('invalid_argument');
    return parsed;
  }

  put(bucket: StorageBucket, key: string, body: Buffer, contentType: string): Promise<void> {
    const { ext } = this.check(bucket, key);
    const normalized = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
    if (contentTypeForExtension(ext) !== normalized || body.length === 0 || body.length > BUCKET_POLICY[bucket].maxBytes) {
      return Promise.reject(new ObjectStorageError('invalid_argument'));
    }
    this.objects.set(this.id(bucket, key), { body: Buffer.from(body), contentType: normalized });
    return Promise.resolve();
  }

  get(bucket: StorageBucket, key: string): Promise<Buffer> {
    this.check(bucket, key);
    const hit = this.objects.get(this.id(bucket, key));
    return hit ? Promise.resolve(Buffer.from(hit.body)) : Promise.reject(new ObjectStorageError('not_found'));
  }

  async getStream(bucket: StorageBucket, key: string): Promise<Readable> {
    return ReadableStream.from([await this.get(bucket, key)]);
  }

  delete(bucket: StorageBucket, key: string): Promise<void> {
    this.check(bucket, key);
    this.objects.delete(this.id(bucket, key));
    return Promise.resolve();
  }

  stat(bucket: StorageBucket, key: string): Promise<ObjectStat> {
    this.check(bucket, key);
    const hit = this.objects.get(this.id(bucket, key));
    return hit
      ? Promise.resolve({ size: hit.body.length, contentType: hit.contentType, etag: undefined, lastModified: undefined })
      : Promise.reject(new ObjectStorageError('not_found'));
  }

  presignGet(bucket: StorageBucket, key: string, ttlSeconds?: number): Promise<string> {
    this.check(bucket, key);
    const cap = PRESIGN_TTL_SECONDS[bucket];
    const ttl = clampPresignTtl(ttlSeconds ?? cap, cap);
    return Promise.resolve(`${this.publicEndpoint}/${bucket}/${key}?X-Amz-Expires=${String(ttl)}&X-Amz-Signature=fake`);
  }

  presignLogoForEmail(key: string): Promise<string> {
    return this.presignGet('userAssets', key);
  }
}

/** A module that binds OBJECT_STORAGE to one shared in-memory instance. Pass it in `IdentityHttpModule.register({ providers: [...] })`. */
export function fakeObjectStorageModule(storage: InMemoryObjectStorage = new InMemoryObjectStorage()): new () => object {
  @Module({ providers: [{ provide: OBJECT_STORAGE, useValue: storage }], exports: [OBJECT_STORAGE] })
  class FakeObjectStorageModule {}
  return FakeObjectStorageModule;
}
