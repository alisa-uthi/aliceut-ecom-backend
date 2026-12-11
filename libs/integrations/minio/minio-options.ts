import type { MinioOptions } from './minio-object-storage';

export { logoUrlTtlFromEnv } from '@lib/contracts';

/** Builds adapter options from a process env map. Every connection setting is explicit: nothing about the public host is guessed. */
export function minioOptionsFromEnv(env: Readonly<Record<string, string | undefined>>): MinioOptions {
  const need = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`${name} is required`);
    return v;
  };
  return {
    endpoint: need('MINIO_ENDPOINT'),
    // No default: a presigned URL signed for a guessed host is unusable and, in production, a leak of the wrong host.
    publicEndpoint: need('MINIO_PUBLIC_ENDPOINT'),
    accessKey: need('MINIO_ACCESS_KEY'),
    secretKey: need('MINIO_SECRET_KEY'),
    region: env.MINIO_REGION || 'us-east-1',
    buckets: {
      productImages: env.MINIO_PRODUCT_IMAGES_BUCKET ?? 'product-images',
      kycDocuments: env.MINIO_KYC_DOCS_BUCKET ?? 'kyc-documents',
      userAssets: env.MINIO_USER_ASSETS_BUCKET ?? 'user-assets',
    },
  };
}
