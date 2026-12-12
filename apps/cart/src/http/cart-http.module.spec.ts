import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';

import {
  CATALOG_OFFER_SUMMARY_READER,
  IDENTITY_BUYER_PREFERENCE_READER,
  INVENTORY_STOCK_READER,
  PRICING_DISPLAY_RATE_READER,
  PRICING_OFFER_PRICE_READER,
  SELLER_DIRECTORY,
} from '@lib/contracts';

import { CartService } from './cart/cart.service';
import { CartHttpModule } from './cart-http.module';

@Global()
@Module({ providers: [{ provide: DataSource, useValue: { query: jest.fn() } }], exports: [DataSource] })
class FakeDatabaseModule {}

const ports = [CATALOG_OFFER_SUMMARY_READER, PRICING_OFFER_PRICE_READER, PRICING_DISPLAY_RATE_READER, SELLER_DIRECTORY, INVENTORY_STOCK_READER, IDENTITY_BUYER_PREFERENCE_READER];

@Module({ providers: ports.map((token) => ({ provide: token, useValue: {} })), exports: ports })
class FakePortsModule {}

describe('CartHttpModule', () => {
  it('should compile with the six libs/contracts ports supplied by the composition root', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ CART_USER_MAX_INFLIGHT: 2, CART_LOCK_TIMEOUT_MS: 500 })] }), FakeDatabaseModule, CartHttpModule.register({ providers: [FakePortsModule] })] }).compile();

    expect(moduleRef.get(CartService)).toBeInstanceOf(CartService);
    await moduleRef.close();
  });
});
