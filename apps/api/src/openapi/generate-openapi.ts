import 'reflect-metadata';

import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';

import { configureApp, configureObservability } from '@lib/shared';

import { createOpenApiDocument, serializeOpenApiDocument } from './openapi';

/**
 * Fixed placeholder environment for document generation. The document depends on route metadata
 * only, so no real value is read and no connection is made: the health adapters create their
 * clients on the first probe, and generation never probes. Fixed values also keep the output
 * independent of the machine it runs on.
 */
export const OPENAPI_GENERATION_ENV: Readonly<Record<string, string>> = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'fatal',
  DATABASE_URL: 'postgres://openapi:openapi@127.0.0.1:1/openapi',
  MONGODB_URI: 'mongodb://127.0.0.1:1/openapi',
  REDIS_URL: 'redis://127.0.0.1:1',
  MINIO_ENDPOINT: '127.0.0.1',
  MINIO_ACCESS_KEY: 'openapi',
  MINIO_SECRET_KEY: 'openapi',
  AES_ENCRYPTION_KEY: '0'.repeat(64),
  JWT_SECRET: 'openapi-generation-placeholder-secret-0123456789',
  KAFKA_BROKERS: '127.0.0.1:1',
  SCHEMA_REGISTRY_URL: 'http://127.0.0.1:1',
  ELASTICSEARCH_NODE: 'http://127.0.0.1:1',
  GOOGLE_CLIENT_ID: 'openapi',
  GOOGLE_CLIENT_SECRET: 'openapi',
  FACEBOOK_APP_ID: 'openapi',
  FACEBOOK_APP_SECRET: 'openapi',
};

/**
 * Builds the OpenAPI document of the real AppModule without a listener: the Nest application is
 * created from the testing module, configured exactly like production (prefix, versioning),
 * initialised so routes are registered, then closed. Returns the deterministic JSON text.
 */
export async function generateOpenApiJson(): Promise<string> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(OPENAPI_GENERATION_ENV)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    // ConfigModule.forRoot validates when the module file is evaluated, so load it after the env is set.
    const { AppModule } = await import('../app.module');
    // The document depends on route metadata only, so the DataSource is a stub: generation opens no connection.
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DataSource)
      .useValue({ query: () => Promise.reject(new Error('no database during OpenAPI generation')), destroy: () => Promise.resolve(), isInitialized: false })
      .compile();
    const app = moduleRef.createNestApplication({ logger: false });
    try {
      configureApp(app, configureObservability(app));
      await app.init();
      return serializeOpenApiDocument(createOpenApiDocument(app));
    } finally {
      await app.close();
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}
