import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { HttpProductIndexWriter } from './http-product-index-writer';
import type { ProductIndexWriter } from './product-index-writer';

export const PRODUCT_INDEX_WRITER = Symbol('ProductIndexWriter');

/** Provides the Elasticsearch writer every consumer handler calls. Reads ELASTICSEARCH_NODE. */
@Module({
  providers: [
    {
      provide: PRODUCT_INDEX_WRITER,
      inject: [ConfigService],
      useFactory: (config: ConfigService): ProductIndexWriter => new HttpProductIndexWriter(config.getOrThrow<string>('ELASTICSEARCH_NODE')),
    },
  ],
  exports: [PRODUCT_INDEX_WRITER],
})
export class SearchWriterModule {}
