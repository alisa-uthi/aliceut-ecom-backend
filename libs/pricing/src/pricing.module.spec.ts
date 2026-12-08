import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';

import { PricingApplicationService } from './application/pricing.application-service';
import { PricingModule } from './pricing.module';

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

describe('PricingModule (HTTP side)', () => {
  it('should compile with its PlatformModule import and the optional refresh handler absent, and refreshRates() should reject', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [FakeDatabaseModule, PricingModule] }).compile();

    const service = moduleRef.get(PricingApplicationService);

    await expect(service.refreshRates()).rejects.toThrow('PricingJobsModule');
    await moduleRef.close();
  });
});
