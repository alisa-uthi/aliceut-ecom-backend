import { Controller, Get, Req, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

import { configureApp } from './configure-app';
import { configureObservability } from './configure-observability';
import type { TrustProxySetting } from './trust-proxy';
import { AppLoggerModule } from '../logger/app-logger.module';

@Controller('whoami')
class WhoAmI {
  @Get()
  ip(@Req() req: { ip: string }): { ip: string } {
    return { ip: req.ip };
  }
}

async function boot(trustProxy?: TrustProxySetting): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ SERVICE_NAME: 't', LOG_LEVEL: 'fatal' })] }), AppLoggerModule.forRoot()],
    controllers: [WhoAmI],
  }).compile();
  const app = moduleRef.createNestApplication();
  configureApp(app, configureObservability(app), trustProxy === undefined ? {} : { trustProxy });
  await app.init();
  return app;
}
const ipSeen = async (app: INestApplication, forwarded: string): Promise<string> =>
  ((await request(app.getHttpServer() as App).get('/api/v1/whoami').set('X-Forwarded-For', forwarded).expect(200)).body as { ip: string }).ip;

describe('trust proxy in configureApp', () => {
  it('should ignore a spoofed X-Forwarded-For when TRUST_PROXY is unset', async () => {
    const app = await boot();

    const ip = await ipSeen(app, '1.2.3.4');

    expect(ip).not.toBe('1.2.3.4');
    expect(ip).toMatch(/127\.0\.0\.1|::1/);
    await app.close();
  });

  it('should ignore it for a hop count of 0 (false)', async () => {
    const app = await boot(false);

    expect(await ipSeen(app, '1.2.3.4')).not.toBe('1.2.3.4');
    await app.close();
  });

  it('should honour the right-most entry for one trusted hop, and not the client-supplied left-most', async () => {
    const app = await boot(1);

    // The proxy appends the real peer: "client-supplied, real-client". One trusted hop means the last entry is the client.
    expect(await ipSeen(app, '9.9.9.9, 198.51.100.7')).toBe('198.51.100.7');
    await app.close();
  });

  it('should skip two trusted hops for a CDN plus a balancer', async () => {
    const app = await boot(2);

    expect(await ipSeen(app, '9.9.9.9, 198.51.100.7, 10.0.0.5')).toBe('198.51.100.7');
    await app.close();
  });

  it('should trust a proxy named by address only when the peer is that address', async () => {
    const trusted = await boot(['127.0.0.1', '::1']);
    const untrusted = await boot(['203.0.113.250']);

    expect(await ipSeen(trusted, '198.51.100.7')).toBe('198.51.100.7');
    expect(await ipSeen(untrusted, '198.51.100.7')).not.toBe('198.51.100.7');
    await trusted.close();
    await untrusted.close();
  });
});
