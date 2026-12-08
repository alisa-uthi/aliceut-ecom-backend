import type { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

import { PricingDatabaseModule, PRICING_FX_REFRESH_APPLICATION_NAME } from './pricing-database.module';

const initialize = jest.fn();
const captured: Array<Record<string, unknown>> = [];

jest.mock('typeorm', () => ({
  DataSource: jest.fn().mockImplementation((options: Record<string, unknown>) => {
    captured.push(options);
    return { initialize };
  }),
}));

const config = {
  getOrThrow: (key: string): unknown =>
    ({ DATABASE_URL: 'postgres://u:p@h/db', DB_POOL_SIZE: 4, DB_CONNECT_TIMEOUT_MS: 5000, DB_STATEMENT_TIMEOUT_MS: 30000, DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: 60000 })[key],
} as unknown as ConfigService;

type Provider = { useFactory: (config: ConfigService) => Promise<unknown> };

describe('PricingDatabaseModule', () => {
  it('should build the DataSource with the pool, connect timeout, session limits and no synchronize or entities', async () => {
    initialize.mockResolvedValue('ready');
    const providers = Reflect.getMetadata('providers', PricingDatabaseModule) as Provider[];

    await expect(providers[0]!.useFactory(config)).resolves.toBe('ready');

    expect(DataSource).toHaveBeenCalled();
    expect(captured[0]).toMatchObject({
      type: 'postgres',
      synchronize: false,
      entities: [],
      applicationName: PRICING_FX_REFRESH_APPLICATION_NAME,
      poolSize: 4,
      connectTimeoutMS: 5000,
      extra: { options: '-c statement_timeout=30000 -c idle_in_transaction_session_timeout=60000' },
    });
  });

  it('should destroy an initialised DataSource on shutdown and leave an uninitialised one alone', async () => {
    const live = { isInitialized: true, destroy: jest.fn().mockResolvedValue(undefined) };
    const dead = { isInitialized: false, destroy: jest.fn() };

    await new PricingDatabaseModule(live as unknown as DataSource).onApplicationShutdown();
    await new PricingDatabaseModule(dead as unknown as DataSource).onApplicationShutdown();

    expect(live.destroy).toHaveBeenCalledTimes(1);
    expect(dead.destroy).not.toHaveBeenCalled();
  });
});
