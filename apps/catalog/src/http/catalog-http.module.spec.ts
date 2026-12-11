import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';

import { INVENTORY_STOCK_READER, PRICING_DISPLAY_RATE_READER, PRICING_OFFER_PRICE_READER, SELLER_DIRECTORY } from '@lib/contracts';

import { CatalogHttpModule } from './catalog-http.module';
import { ProductsService } from './products/products.service';

@Global()
@Module({ providers: [{ provide: DataSource, useValue: { query: jest.fn() } }], exports: [DataSource] })
class FakeDatabaseModule {}

const ports = [PRICING_OFFER_PRICE_READER, PRICING_DISPLAY_RATE_READER, SELLER_DIRECTORY, INVENTORY_STOCK_READER];

@Module({ providers: ports.map((token) => ({ provide: token, useValue: {} })), exports: ports })
class FakePortsModule {}

describe('CatalogHttpModule', () => {
  it('should compile with the four libs/contracts ports supplied by the composition root', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [FakeDatabaseModule, CatalogHttpModule.register({ providers: [FakePortsModule] })] }).compile();

    expect(moduleRef.get(ProductsService)).toBeInstanceOf(ProductsService);
    await moduleRef.close();
  });
});
