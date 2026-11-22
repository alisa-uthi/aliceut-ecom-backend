import { Controller, Get, Module, VersioningType, type INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

import { ApiModuleTag, buildOperationId } from '@lib/shared';

import { MetricsModule } from './metrics.module';
import { MetricsRegistry } from './metrics.registry';
import { mountMetricsRoute } from './mount-metrics-route';

@ApiModuleTag('Platform')
@Controller('health')
class FakeHealthController {
  @Get()
  get(): { data: { status: string } } {
    return { data: { status: 'ok' } };
  }
}

@Module({ imports: [MetricsModule], controllers: [FakeHealthController] })
class TestAppModule {}

/** The same global setup main.ts applies: prefix, URI versioning. The metrics route must ignore both. */
async function bootApp(path = '/metrics'): Promise<{ app: INestApplication; http: App; metrics: MetricsRegistry }> {
  const moduleRef = await Test.createTestingModule({ imports: [TestAppModule] }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  const metrics = app.get(MetricsRegistry);
  mountMetricsRoute(app, path, metrics);
  await app.init();
  return { app, http: app.getHttpServer() as App, metrics };
}

describe('GET /metrics (exposition route)', () => {
  let app: INestApplication;

  afterEach(async () => {
    await app.close();
  });

  it('should answer 200 with the Prometheus text content type and no authentication', async () => {
    const booted = await bootApp();
    app = booted.app;
    booted.metrics.gauge({ name: 'aliceut_outbox_pending', help: 'pending' }).set(12);

    const res = await request(booted.http).get('/metrics').expect(200);

    // Taken verbatim from the registry. prom-client adds a charset parameter; the version is what
    // Prometheus keys on.
    expect(res.headers['content-type']).toMatch(/^text\/plain;.*version=0\.0\.4/);
    expect(res.text).toMatch(/^aliceut_outbox_pending 12$/m);
  });

  it('should be served at the bare path, OUTSIDE the global prefix and the version', async () => {
    const booted = await bootApp();
    app = booted.app;

    await request(booted.http).get('/metrics').expect(200);
    await request(booted.http).get('/api/v1/metrics').expect(404);
    await request(booted.http).get('/api/metrics').expect(404);
    await request(booted.http).get('/v1/metrics').expect(404);
  });

  it('should follow METRICS_PATH exactly: a configured path is the whole path', async () => {
    const booted = await bootApp('/internal/prom');
    app = booted.app;

    await request(booted.http).get('/internal/prom').expect(200);
    await request(booted.http).get('/metrics').expect(404);
    await request(booted.http).get('/api/v1/internal/prom').expect(404);
  });

  it('should leave the health route under /api/v1 untouched', async () => {
    const booted = await bootApp();
    app = booted.app;

    const res = await request(booted.http).get('/api/v1/health').expect(200);

    expect(res.body).toEqual({ data: { status: 'ok' } });
  });

  it('should refresh gauges from their collect callbacks on every scrape, not once', async () => {
    const booted = await bootApp();
    app = booted.app;
    let backlog = 3;
    booted.metrics.gauge({ name: 'aliceut_outbox_pending', help: 'p', collect: (g) => g.set(backlog) });

    const first = await request(booted.http).get('/metrics').expect(200);
    backlog = 8;
    const second = await request(booted.http).get('/metrics').expect(200);

    expect(first.text).toMatch(/^aliceut_outbox_pending 3$/m);
    expect(second.text).toMatch(/^aliceut_outbox_pending 8$/m);
  });

  it('should answer HTTP 500, not an empty 200, when the exposition itself fails', async () => {
    const booted = await bootApp();
    app = booted.app;
    const registry = (booted.metrics as unknown as { registry: { metrics: () => Promise<string> } }).registry;
    jest.spyOn(registry, 'metrics').mockRejectedValue(new Error('registry broke'));

    const res = await request(booted.http).get('/metrics').expect(500);

    expect(res.text).not.toContain('registry broke');
  });

  it('should answer 200 even when a collect callback throws, never a 500', async () => {
    const booted = await bootApp();
    app = booted.app;
    booted.metrics.gauge({ name: 'aliceut_broken', help: 'x', collect: () => Promise.reject(new Error('relay store down')) });
    booted.metrics.gauge({ name: 'aliceut_fine', help: 'x' }).set(1);

    const res = await request(booted.http).get('/metrics').expect(200);

    expect(res.text).toMatch(/^aliceut_fine 1$/m);
  });

  it('should serve the aliceut_-prefixed default process metrics once the module started', async () => {
    const booted = await bootApp();
    app = booted.app;

    const res = await request(booted.http).get('/metrics').expect(200);

    expect(res.text).toContain('aliceut_process_cpu_user_seconds_total');
    expect(res.text).toContain('aliceut_nodejs_eventloop_lag_seconds');
  });
});

describe('the metrics route and the OpenAPI document', () => {
  it('should not appear in the generated document, which lists only controller routes', async () => {
    const booted = await bootApp();

    const document = SwaggerModule.createDocument(booted.app, new DocumentBuilder().setTitle('t').build(), {
      operationIdFactory: buildOperationId,
    });

    expect(Object.keys(document.paths)).toEqual(['/api/v1/health']);
    expect(JSON.stringify(document)).not.toContain('metrics');
    await booted.app.close();
  });
});
