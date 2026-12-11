import { Logger, Module, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

import { HttpIndexAdmin } from '@lib/integrations/elasticsearch';

import { PgAdvisoryLock } from './pg-advisory-lock';
import { ProductsIndexBootstrap } from './products-index.bootstrap';

/**
 * Creates or verifies the `products` index at consumer start-up. `onModuleInit` is awaited before
 * the application bootstraps, so it finishes before the process's consumer can subscribe.
 * A failure (Elasticsearch down, mapping drift) stops the process rather than leaving it indexing
 * into a dynamically mapped index.
 */
@Module({
  providers: [
    {
      provide: ProductsIndexBootstrap,
      inject: [ConfigService, DataSource],
      useFactory: (config: ConfigService, dataSource: DataSource): ProductsIndexBootstrap =>
        new ProductsIndexBootstrap(new HttpIndexAdmin(config.getOrThrow<string>('ELASTICSEARCH_NODE')), new PgAdvisoryLock(dataSource)),
    },
  ],
  exports: [ProductsIndexBootstrap],
})
export class SearchIndexModule implements OnModuleInit {
  private readonly logger = new Logger(SearchIndexModule.name);

  constructor(private readonly bootstrap: ProductsIndexBootstrap) {}

  async onModuleInit(): Promise<void> {
    const outcome = await this.bootstrap.run();
    this.logger.log({ message: `products index ${outcome}`, context: { index: 'products', outcome } });
  }
}
