import { Module, type DynamicModule, type Type } from '@nestjs/common';

import { CategoriesController } from './categories/categories.controller';
import { CategoriesService } from './categories/categories.service';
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
 */
@Module({})
export class CatalogHttpModule {
  static register(options: { providers: Array<Type<unknown> | DynamicModule> }): DynamicModule {
    return {
      module: CatalogHttpModule,
      imports: options.providers,
      controllers: [CategoriesController, ProductsController],
      providers: [{ provide: CATALOG_REPOSITORY, useClass: CatalogTypeOrmRepository }, { provide: CATALOG_CLOCK, useValue: (): number => Date.now() }, CategoriesService, ProductsService],
    };
  }
}
