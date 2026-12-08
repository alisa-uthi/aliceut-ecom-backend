import { Global, Module, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

/**
 * The consumer process's one TypeORM DataSource, global so `platform` can inject it (the processed_event store) and the
 * index bootstrap can take its advisory lock.
 *
 * `synchronize` is false in every environment and no entity is registered: the schema comes from
 * the raw-SQL migrations alone and `platform` reaches its tables through explicit SQL. Provided
 * directly instead of through @nestjs/typeorm: that package is ESM-only, and the DataSource is
 * all the dedupe store needs.
 *
 * Server-side limits are set per session so a hung statement or a forgotten transaction cannot hold
 * row locks (or the bootstrap advisory lock) indefinitely: `statement_timeout` and
 * `idle_in_transaction_session_timeout`. The pool is sized explicitly and a connect cannot hang. The application name is
 * the process's SERVICE_NAME (aliceut-search-<topic>), so an operator can tell which process holds a lock in pg_stat_activity.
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
          applicationName: config.getOrThrow<string>('SERVICE_NAME'),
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
