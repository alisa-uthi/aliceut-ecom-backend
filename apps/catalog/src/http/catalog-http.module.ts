import { Module, type DynamicModule, type Type } from '@nestjs/common';

import { CATALOG_OFFER_SUMMARY_READER } from '@lib/contracts';

import { CategoriesController } from './categories/categories.controller';
import { CategoriesService } from './categories/categories.service';
import { OfferSummaryService } from './offers/offer-summary.service';
import { ProductsController } from './products/products.controller';
import { ProductsService } from './products/products.service';
import { CATALOG_CLOCK } from '../config/catalog.options';
import { CATALOG_REPOSITORY } from '../domain/repositories/catalog.repository.interface';
import { CatalogTypeOrmRepository } from '../persistence/catalog.typeorm-repository';

/**
 * The only thing `apps/api` imports from catalog. Needs a global `DataSource` (the API's DatabaseModule).
 * It owns the `catalog` schema and reads nothing else: the composition root passes the modules that export the
 * libs/contracts tokens it needs (PRICING_OFFER_PRICE_READER, PRICING_DISPLAY_RATE_READER, SELLER_DIRECTORY,
 * INVENTORY_STOCK_READER): `CatalogHttpModule.register({ providers: [...] })`.
 * It exports CATALOG_OFFER_SUMMARY_READER (libs/contracts) for the cart: the composition root passes the one registered
 * instance to `CartHttpModule.register`, so no table or repository leaves the app.
 */
@Module({})
export class CatalogHttpModule {
  static register(options: { providers: Array<Type<unknown> | DynamicModule> }): DynamicModule {
    return {
      module: CatalogHttpModule,
      imports: options.providers,
      controllers: [CategoriesController, ProductsController],
      providers: [{ provide: CATALOG_REPOSITORY, useClass: CatalogTypeOrmRepository }, { provide: CATALOG_CLOCK, useValue: (): number => Date.now() }, CategoriesService, ProductsService, OfferSummaryService, { provide: CATALOG_OFFER_SUMMARY_READER, useExisting: OfferSummaryService }],
      exports: [CATALOG_OFFER_SUMMARY_READER],
    };
  }
}
