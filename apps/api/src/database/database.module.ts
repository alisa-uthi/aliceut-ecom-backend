import { Global, Module, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

/** Name shown in pg_stat_activity, so an operator can tell the api's connections from the other processes'. */
export const API_APPLICATION_NAME = 'aliceut-api';

/**
 * The api process's one TypeORM DataSource, global so every feature module can inject it.
 *
 * `synchronize` is false and no entity is registered: the schema comes from the raw-SQL migrations
 * alone and each module reaches its tables through explicit SQL. Provided directly instead of through
 * @nestjs/typeorm, which is ESM-only, as the DatabaseModule of every other app does.
 *
 * Server-side limits are set per session so one hung statement or a forgotten transaction cannot hold
 * a pooled connection (and any lock it holds) indefinitely.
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
          applicationName: API_APPLICATION_NAME,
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
