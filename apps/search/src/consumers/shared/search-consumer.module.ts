import { Module, type DynamicModule, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { HealthModule } from '@lib/platform';
import { ConsumerMetricsModule, KafkaConsumerModule } from '@lib/platform/consumer';
import { AppLoggerModule, CorrelationMiddleware } from '@lib/shared';

import type { SearchConsumerGroup } from './search-consumer';
import {
  SEARCH_CONSUMER_ENV_FILE_PATHS,
  SEARCH_CONSUMER_ENV_VALIDATION_OPTIONS,
  searchConsumerEnvSchema,
} from '../../config/env.validation';
import { DatabaseModule } from '../../database/database.module';
import { SearchConsumerHealthController } from '../../health/search-consumer-health.controller';
import { SearchIndexModule } from '../../index/search-index.module';
import type { ProductIndexWriter } from '../../writer/product-index-writer';
import { PRODUCT_INDEX_WRITER, SearchWriterModule } from '../../writer/search-writer.module';

/** Default SERVICE_NAME of a group's process: `search.offer-changed` -> `aliceut-search-offer-changed`. */
export function searchConsumerServiceName(group: string): string {
  return `aliceut-${group.replace(/\./g, '-')}`;
}

/**
 * The root module of ONE search consumer process: its env, logger, health, Postgres, the products index bootstrap
 * (`SearchIndexModule.onModuleInit`, which finishes before the consumer starts in `onApplicationBootstrap`), the Kafka
 * group consumer for the group and the consumer gauge. Everything is derived from `definition.group`
 * (`search.<topic>`), so there is no second name to get wrong. The process serves HTTP solely for /api/v1/health and /metrics.
 *
 * `register()` calls `ConfigModule.forRoot`, which loads and validates the environment, so it must be called when the
 * process starts (each `<topic>.module.ts` exports a function that does), never while a module file is imported.
 */
@Module({})
export class SearchConsumerModule implements NestModule {
  static register(definition: SearchConsumerGroup): DynamicModule {
    return {
      module: SearchConsumerModule,
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          envFilePath: SEARCH_CONSUMER_ENV_FILE_PATHS,
          validationSchema: searchConsumerEnvSchema(searchConsumerServiceName(definition.group)),
          validationOptions: SEARCH_CONSUMER_ENV_VALIDATION_OPTIONS,
        }),
        AppLoggerModule.forRoot(),
        HealthModule.forConsumer(),
        DatabaseModule,
        SearchIndexModule,
        KafkaConsumerModule.register({
          group: definition.group,
          topic: definition.topic,
          settingsPrefix: 'SEARCH_CONSUMER',
          imports: [SearchWriterModule],
          inject: [PRODUCT_INDEX_WRITER],
          handler: (writer: ProductIndexWriter) => (event) => definition.handle(event, writer),
        }),
        ConsumerMetricsModule,
      ],
      controllers: [SearchConsumerHealthController],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*path');
  }
}
