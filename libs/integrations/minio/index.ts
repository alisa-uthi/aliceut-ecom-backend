// MinIO object storage adapter (`@lib/integrations/minio`). Implements the ObjectStorage port from libs/contracts.
export { MINIO_OPTIONS, MinioObjectStorage, OBJECT_STORAGE } from './minio-object-storage';
export type { MinioOptions } from './minio-object-storage';
export { MinioModule } from './minio.module';
export { logoUrlTtlFromEnv, minioOptionsFromEnv } from './minio-options';
