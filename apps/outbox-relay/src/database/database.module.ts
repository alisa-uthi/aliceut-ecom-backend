import { Global, Module, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

/** Name shown in pg_stat_activity, so an operator can tell which process holds the relay lock. */
export const OUTBOX_RELAY_APPLICATION_NAME = 'aliceut-outbox-relay';

/**
 * The outbox-relay process's one TypeORM DataSource, global so `platform` can inject it.
 *
 * `synchronize` is false in every environment and no entity is registered: the schema comes from
 * the raw-SQL migrations alone and `platform` reaches its tables through explicit SQL. Provided
 * directly instead of through @nestjs/typeorm: that package is ESM-only, and the DataSource is
 * all the relay needs.
 *
 * Server-side limits are set per session so a hung statement or a forgotten transaction cannot hold
 * row locks (or the relay's advisory lock) indefinitely: `statement_timeout` and
 * `idle_in_transaction_session_timeout`. The pool is sized explicitly and a connect cannot hang.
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
          applicationName: OUTBOX_RELAY_APPLICATION_NAME,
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
export class DatabaseModule implements OnApplicationShutdown {
  constructor(private readonly dataSource: DataSource) {}

  async onApplicationShutdown(): Promise<void> {
    if (this.dataSource.isInitialized) {
      await this.dataSource.destroy();
    }
  }
}
