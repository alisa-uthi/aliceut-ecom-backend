import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';

import { buildOperationId, OPENAPI_TAGS, SHARED_OPENAPI_MODELS } from '@lib/shared';

export const SWAGGER_PATH = 'api/docs';
export const OPENAPI_TITLE = 'AliceUT API';
export const OPENAPI_VERSION = '1.0.0';

export function buildSwaggerConfig(): Omit<OpenAPIObject, 'paths'> {
  const builder = new DocumentBuilder()
    .setTitle(OPENAPI_TITLE)
    .setDescription(
      'AliceUT Phase 1 REST API. Amounts are decimal strings, lists are cursor-paginated ({ data, meta }), ' +
        'and every error is { statusCode, error, message }.',
    )
    .setVersion(OPENAPI_VERSION)
    .addBearerAuth();
  for (const tag of OPENAPI_TAGS) {
    builder.addTag(tag);
  }
  return builder.build();
}

/** Recursively sorts object keys so the serialised document is byte-stable. Array order is kept. */
export function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, sortKeysDeep(record[key])]),
    );
  }
  return value;
}

/** The document of the routes registered on `app`, operationIds named `<Module>_<method>`. */
export function createOpenApiDocument(app: INestApplication): OpenAPIObject {
  return SwaggerModule.createDocument(app, buildSwaggerConfig(), {
    operationIdFactory: buildOperationId,
    extraModels: [...SHARED_OPENAPI_MODELS],
  });
}

/** Deterministic serialisation: sorted keys, two-space indent, one trailing newline. */
export function serializeOpenApiDocument(document: OpenAPIObject): string {
  return `${JSON.stringify(sortKeysDeep(document), null, 2)}\n`;
}

/** Serves Swagger UI at `api/docs` (module-architecture 8.1: no version prefix, serves all versions). */
export function setupSwagger(app: INestApplication): OpenAPIObject {
  const document = createOpenApiDocument(app);
  SwaggerModule.setup(SWAGGER_PATH, app, document);
  return document;
}

/** Swagger UI is a development aid: it is never served by a production process (C6). */
export function shouldServeSwaggerUi(nodeEnv: string | undefined): boolean {
  return nodeEnv !== 'production';
}

/**
 * Serves Swagger UI unless `nodeEnv` is production. Returns the document when it was served and
 * undefined when it was not. The OpenAPI JSON generator (`createOpenApiDocument`, used by
 * `npm run openapi:generate`) is independent of this and keeps working in every environment.
 */
export function setupSwaggerUnlessProduction(app: INestApplication, nodeEnv: string | undefined): OpenAPIObject | undefined {
  return shouldServeSwaggerUi(nodeEnv) ? setupSwagger(app) : undefined;
}
