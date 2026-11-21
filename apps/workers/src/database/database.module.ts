import { Global, Module, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

/**
 * The workers process's one TypeORM DataSource, global so `platform` can inject it.
 *
 * `synchronize` is false in every environment and no entity is registered: the schema comes from
 * the raw-SQL migrations alone and `platform` reaches its tables through explicit SQL. Provided
 * directly instead of through @nestjs/typeorm: that package is ESM-only, and the DataSource is
 * all the relay and the processed-event store need (backend-module-architecture 9 shows
 * `TypeOrmModule.forRootAsync` as the usual wiring; the connection settings are the same).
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
