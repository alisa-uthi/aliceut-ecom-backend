import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { bootstrapEntry } from './bootstrap-entry';
import { configureApp } from '../http/configure-app';
import { configureObservability } from '../http/configure-observability';

jest.mock('@nestjs/core', () => ({ NestFactory: { create: jest.fn() } }));
jest.mock('../http/configure-app', () => ({ configureApp: jest.fn() }));
jest.mock('../http/configure-observability', () => ({ configureObservability: jest.fn() }));

class RootModule {}

function buildApp(values: Record<string, unknown>) {
  const calls: string[] = [];
  const config = {
    getOrThrow: jest.fn((key: string) => {
      if (!(key in values)) throw new Error(`missing ${key}`);
      return values[key];
    }),
  };
  const app = {
    get: jest.fn(() => config),
    enableShutdownHooks: jest.fn(() => calls.push('shutdown')),
    listen: jest.fn(() => {
      calls.push('listen');
      return Promise.resolve();
    }),
  };
  return { app: app as unknown as INestApplication, raw: app, config, calls };
}

describe('bootstrapEntry', () => {
  const logger = { tag: 'logger' };

  beforeEach(() => {
    jest.clearAllMocks();
    (configureObservability as jest.Mock).mockReturnValue(logger);
  });

  it('wires observability, app config, metrics and shutdown hooks, then listens on the configured port', async () => {
    const { app, raw, calls } = buildApp({ PORT_X: 3100, METRICS_X: '/metrics' });
    (NestFactory.create as jest.Mock).mockResolvedValue(app);
    (configureApp as jest.Mock).mockImplementation(() => calls.push('configureApp'));
    (configureObservability as jest.Mock).mockImplementation(() => {
      calls.push('observability');
      return logger;
    });
    const mountMetrics = jest.fn(() => calls.push('metrics'));

    const result = await bootstrapEntry(RootModule, { portKey: 'PORT_X', metricsPathKey: 'METRICS_X', mountMetrics });

    expect(NestFactory.create).toHaveBeenCalledWith(RootModule, { bufferLogs: true });
    expect(configureApp).toHaveBeenCalledWith(app, logger, undefined);
    expect(mountMetrics).toHaveBeenCalledWith(app, '/metrics');
    expect(raw.listen).toHaveBeenCalledWith(3100);
    expect(calls).toEqual(['observability', 'configureApp', 'metrics', 'shutdown', 'listen']);
    expect(result).toBe(app);
  });

  it('passes appOptions output to configureApp and runs beforeListen before listening', async () => {
    const { app, config, calls } = buildApp({ PORT: 3000, METRICS_PATH: '/m' });
    (NestFactory.create as jest.Mock).mockResolvedValue(app);
    (configureObservability as jest.Mock).mockImplementation(() => {
      calls.push('observability');
      return logger;
    });
    (configureApp as jest.Mock).mockImplementation(() => calls.push('configureApp'));
    const beforeListen = jest.fn(() => calls.push('before'));
    const appOptions = jest.fn(() => {
      calls.push('appOptions');
      return { allowedOrigins: 'http://a' };
    });
    const mountMetrics = jest.fn(() => calls.push('metrics'));

    await bootstrapEntry(RootModule, {
      portKey: 'PORT',
      metricsPathKey: 'METRICS_PATH',
      mountMetrics,
      appOptions,
      beforeListen,
    });

    expect(appOptions).toHaveBeenCalledWith(config);
    expect(configureApp).toHaveBeenCalledWith(app, logger, { allowedOrigins: 'http://a' });
    expect(beforeListen).toHaveBeenCalledWith(app, config);
    expect(calls).toEqual(['observability', 'appOptions', 'configureApp', 'metrics', 'before', 'shutdown', 'listen']);
  });

  it('rejects without listening when a required config key is missing', async () => {
    const { app, raw } = buildApp({ METRICS_PATH: '/m' });
    (NestFactory.create as jest.Mock).mockResolvedValue(app);

    await expect(
      bootstrapEntry(RootModule, { portKey: 'PORT', metricsPathKey: 'METRICS_PATH', mountMetrics: jest.fn() }),
    ).rejects.toThrow('missing PORT');
    expect(raw.listen).not.toHaveBeenCalled();
  });
});
