import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';

import { PRICING_DISPLAY_RATE_READER, type DisplayRateReader } from '@lib/contracts';

import { PricingHttpModule } from './pricing-http.module';

/** The API's DatabaseModule is global and provides the DataSource; a fake one stands in for it. */
@Global()
@Module({
  providers: [
    { provide: DataSource, useValue: { query: jest.fn(), transaction: jest.fn() } },
    { provide: ConfigService, useValue: { getOrThrow: (): number => 24 } },
  ],
  exports: [DataSource, ConfigService],
})
class FakeDatabaseModule {}

describe('PricingHttpModule', () => {
  it('should compile with its PlatformModule import and expose the display-rate reader token of libs/contracts', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [FakeDatabaseModule, PricingHttpModule] }).compile();

    const reader = moduleRef.get<DisplayRateReader>(PRICING_DISPLAY_RATE_READER);

    expect(typeof reader.getDisplayRate).toBe('function');
    await moduleRef.close();
  });
});
