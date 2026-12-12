import { Module, type DynamicModule, type Type } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { CartController } from './cart/cart.controller';
import { CartService } from './cart/cart.service';
import { CART_OPTIONS, type CartOptions } from '../config/cart.options';
import { CART_REPOSITORY } from '../domain/repositories/cart.repository.interface';
import { CartTypeOrmRepository } from '../persistence/cart.typeorm-repository';

/**
 * The only thing `apps/api` imports from cart. Needs a global `DataSource` (the API's DatabaseModule). It owns the `cart`
 * schema and reads nothing else: the composition root passes the modules that export the libs/contracts tokens it needs
 * (CATALOG_OFFER_SUMMARY_READER, PRICING_OFFER_PRICE_READER, PRICING_DISPLAY_RATE_READER, SELLER_DIRECTORY,
 * INVENTORY_STOCK_READER, IDENTITY_BUYER_PREFERENCE_READER): `CartHttpModule.register({ providers: [...] })`.
 * `CART_USER_MAX_INFLIGHT` (default 3) and `CART_LOCK_TIMEOUT_MS` (default 2000) come from the env. The routes need the global JwtAuthGuard of the composition root; the BUYER check is the RolesGuard on the controller.
 */
@Module({})
export class CartHttpModule {
  static register(options: { providers: Array<Type<unknown> | DynamicModule> }): DynamicModule {
    return {
      module: CartHttpModule,
      imports: options.providers,
      controllers: [CartController],
      providers: [
        {
          provide: CART_OPTIONS,
          inject: [ConfigService],
          useFactory: (config: ConfigService): CartOptions => ({
            userMaxInflight: config.get<number>('CART_USER_MAX_INFLIGHT') ?? 3,
            lockTimeoutMs: config.get<number>('CART_LOCK_TIMEOUT_MS') ?? 2000,
          }),
        },
        { provide: CART_REPOSITORY, useClass: CartTypeOrmRepository },
        CartService,
      ],
    };
  }
}
