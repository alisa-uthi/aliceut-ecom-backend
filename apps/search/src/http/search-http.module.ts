import { Module, type DynamicModule, type Type } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PRODUCT_SEARCH_CLIENT } from '@lib/contracts';

import { HttpProductSearchClient, SEARCH_CLIENT_OPTIONS, SEARCH_FETCH, searchClientOptions } from './search/product-search.client';
import { ProductSearchService } from './search/product-search.service';
import { SearchController } from './search/search.controller';

/**
 * The API side of search: a read-only query service over the `products` index. It owns no
 * Postgres table and writes nothing; the index is written by the search consumers. Prices are
 * converted through the PRICING_DISPLAY_RATE_READER token (libs/contracts), never by reading `pricing.*` here.
 * The composition root (apps/api) wires a module that exports that token: `SearchHttpModule.register({ displayRates: [...] })`.
 */
@Module({})
export class SearchHttpModule {
  static register(options: { displayRates: Array<Type<unknown> | DynamicModule> }): DynamicModule {
    return {
      module: SearchHttpModule,
      imports: options.displayRates,
      controllers: [SearchController],
      providers: [
        { provide: SEARCH_CLIENT_OPTIONS, inject: [ConfigService], useFactory: searchClientOptions },
        { provide: SEARCH_FETCH, useValue: (url: string, init: Parameters<typeof fetch>[1]) => fetch(url, init) },
        { provide: PRODUCT_SEARCH_CLIENT, useClass: HttpProductSearchClient },
        ProductSearchService,
      ],
    };
  }
}
