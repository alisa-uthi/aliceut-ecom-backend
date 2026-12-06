import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Controller, Get, VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';

import { ApiModuleTag, buildOperationId, OPENAPI_TAGS } from '@lib/shared';

import { run as runCli, OPENAPI_FILE } from '../../../tools/openapi/openapi-cli';
import { applyTestEnv, buildApiTestEnv, NO_DATABASE } from '../../../tools/test-env';
import { generateOpenApiJson } from '../src/openapi/generate-openapi';
import { createOpenApiDocument, serializeOpenApiDocument, setupSwagger, sortKeysDeep, SWAGGER_PATH } from '../src/openapi/openapi';

interface OpenApiDocument {
  openapi: string;
  tags: Array<{ name: string }>;
  paths: Record<string, Record<string, { operationId: string; tags: string[]; responses: Record<string, unknown> }>>;
  components: { schemas: Record<string, { properties?: Record<string, unknown> }> };
}

describe('OpenAPI generation', () => {
  let json: string;
  let doc: OpenApiDocument;

  beforeAll(async () => {
    json = await generateOpenApiJson();
    doc = JSON.parse(json) as OpenApiDocument;
  }, 60_000);

  it('should be byte-identical across two generations', async () => {
    expect(await generateOpenApiJson()).toBe(json);
  }, 60_000);

  it('should end with one newline and have keys in sorted order at every level', () => {
    expect(json.endsWith('}\n')).toBe(true);
    expect(JSON.stringify(sortKeysDeep(JSON.parse(json)), null, 2) + '\n').toBe(json);
  });

  it('should describe the health route as Platform_getHealth under /api/v1, tagged Platform, with 200 and 503', () => {
    const operation = doc.paths['/api/v1/health']?.['get'];

    expect(operation?.operationId).toBe('Platform_getHealth');
    expect(operation?.tags).toEqual(['Platform']);
    expect(Object.keys(operation?.responses ?? {})).toEqual(['200', '503']);
  });

  it('should declare exactly the api-conventions tag list, in order', () => {
    expect(doc.tags.map((tag) => tag.name)).toEqual([...OPENAPI_TAGS]);
  });

  it('should document the error envelope, the cursor page meta and the health 503 body', () => {
    const { schemas } = doc.components;

    expect(Object.keys(schemas.ErrorEnvelopeDto?.properties ?? {}).sort()).toEqual(['error', 'errors', 'message', 'statusCode']);
    expect(Object.keys(schemas.CursorPageMetaDto?.properties ?? {}).sort()).toEqual(['hasMore', 'nextCursor']);
    expect(Object.keys(schemas.HealthUnavailableDto?.properties ?? {})).toEqual(expect.arrayContaining(['data', 'error', 'statusCode']));
  });

  it('should not read the committed file path from a different working directory', () => {
    expect(OPENAPI_FILE).toMatch(/libs[\\/]contracts[\\/]openapi[\\/]aliceut-v1\.json$/);
  });

  describe('drift check', () => {
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'aliceut-openapi-test-'));
      jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
      jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    });

    afterEach(() => {
      jest.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    });

    it('should generate the file and then pass the check against it', async () => {
      const target = join(dir, 'nested', 'aliceut-v1.json');

      expect(await runCli('generate', target)).toBe(0);
      expect(readFileSync(target, 'utf8')).toBe(json);
      expect(await runCli('check', target)).toBe(0);
    }, 60_000);

    it('should exit non-zero when the committed file differs', async () => {
      const target = join(dir, 'aliceut-v1.json');
      writeFileSync(target, json.replace('AliceUT API', 'Stale API'));

      expect(await runCli('check', target)).toBe(1);
    }, 60_000);

    it('should exit non-zero when the committed file is missing', async () => {
      expect(await runCli('check', join(dir, 'absent.json'))).toBe(1);
    }, 60_000);

    it('should match the committed libs/contracts/openapi/aliceut-v1.json', async () => {
      expect(await runCli('check')).toBe(0);
    }, 60_000);
  });
});

describe('operationId naming', () => {
  it('should be <Module>_<method> from the controller tag', () => {
    @ApiModuleTag('Orders')
    @Controller('orders')
    class OrdersProbeController {
      @Get()
      placeOrder(): void {
        return undefined;
      }
    }

    expect(buildOperationId(OrdersProbeController.name, 'placeOrder')).toBe('Orders_placeOrder');
  });

  it('should fail loudly for a controller without a module tag', () => {
    expect(() => buildOperationId('UntaggedController', 'list')).toThrow(/@ApiModuleTag/);
  });
});

describe('Swagger UI at api/docs', () => {
  let app: INestApplication;
  let restoreEnv: () => void;

  beforeAll(async () => {
    restoreEnv = applyTestEnv(buildApiTestEnv());
    const { AppModule } = await import('../src/app.module');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DataSource)
      .useValue(NO_DATABASE)
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  });

  afterAll(async () => {
    await app.close();
    restoreEnv();
  });

  it('should serve the document JSON next to the UI at the path of module-architecture 8.1', async () => {
    // As in main.ts: Swagger is set up before the application is initialised.
    const document = setupSwagger(app);
    await app.init();

    expect(SWAGGER_PATH).toBe('api/docs');
    expect(Object.keys(document.paths)).toEqual(Object.keys(createOpenApiDocument(app).paths));
    const ui = await request(app.getHttpServer() as App).get('/api/docs').expect(200);
    expect(ui.text).toContain('swagger-ui');
  });

  it('should serialise the same document to the same text', () => {
    expect(serializeOpenApiDocument(createOpenApiDocument(app))).toBe(serializeOpenApiDocument(createOpenApiDocument(app)));
  });
});
