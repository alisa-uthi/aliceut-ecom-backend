import { Global, Module, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

/** Name shown in pg_stat_activity, so an operator can tell which process holds a lock. */
export const PRICING_FX_REFRESH_APPLICATION_NAME = 'aliceut-pricing-fx-refresh';

/**
 * The fx-refresh process's one TypeORM DataSource, global so `platform` can inject it. Same configuration as the
 * outbox-relay and search DataSources: `synchronize` false, no entity (raw SQL only), per-session statement and idle-in-transaction
 * limits so a hung statement cannot hold the job's advisory lock, an explicit pool and a bounded connect.
 */
@Global()
@Module({
  providers: [
    {
      provide: DataSource,
      inject: [ConfigService],
      useFactory: async (config: ConfigService): Promise<DataSource> =>
        new DataSource({
          type: 'postgres',
          url: config.getOrThrow<string>('DATABASE_URL'),
          synchronize: false,
          entities: [],
          applicationName: PRICING_FX_REFRESH_APPLICATION_NAME,
          poolSize: config.getOrThrow<number>('DB_POOL_SIZE'),
          connectTimeoutMS: config.getOrThrow<number>('DB_CONNECT_TIMEOUT_MS'),
          extra: {
            options: `-c statement_timeout=${config.getOrThrow<number>('DB_STATEMENT_TIMEOUT_MS')} -c idle_in_transaction_session_timeout=${config.getOrThrow<number>('DB_IDLE_IN_TRANSACTION_TIMEOUT_MS')}`,
          },
        }).initialize(),
    },
  ],
  exports: [DataSource],
})
export class PricingDatabaseModule implements OnApplicationShutdown {
  constructor(private readonly dataSource: DataSource) {}

  async onApplicationShutdown(): Promise<void> {
    if (this.dataSource.isInitialized) {
      await this.dataSource.destroy();
    }
  }
}
