import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PricingModule } from '@lib/pricing';

import { SearchController } from './query/http/search.controller';
import { HttpProductSearchClient, PRODUCT_SEARCH_CLIENT, SEARCH_CLIENT_OPTIONS, SEARCH_FETCH, searchClientOptions } from './query/product-search.client';
import { ProductSearchService } from './query/product-search.service';

/**
 * The API side of search: a read-only query service over the `products` index. It owns no
 * Postgres table and writes nothing; the index is written by workers consumers. Prices are
 * converted through PricingApplicationService, never by reading `pricing.*` here.
 */
@Module({
  imports: [PricingModule],
  controllers: [SearchController],
  providers: [
    { provide: SEARCH_CLIENT_OPTIONS, inject: [ConfigService], useFactory: searchClientOptions },
    { provide: SEARCH_FETCH, useValue: (url: string, init: Parameters<typeof fetch>[1]) => fetch(url, init) },
    { provide: PRODUCT_SEARCH_CLIENT, useClass: HttpProductSearchClient },
    ProductSearchService,
  ],
})
export class SearchModule {}
