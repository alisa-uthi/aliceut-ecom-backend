import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches } from 'class-validator';

/** Query of GET /pricing/offers/:offerId/effective-price. */
export class EffectivePriceQueryDto {
  @ApiProperty({
    example: 'THB',
    description: "The buyer's requested display currency. It never chooses the price row: an offer has exactly one pricing currency.",
  })
  @IsString()
  // Shape only. Whether the code is a currency sellers may price in is a 422 from the service, per the spec.
  @Matches(/^[A-Z]{3}$/, { message: 'currency must be a three-letter ISO 4217 code' })
  currency!: string;
}

export class EffectivePriceDto {
  @ApiProperty({ format: 'uuid' })
  offerId!: string;

  @ApiProperty({ example: '99.99', description: "The resolved price row's amount, at the offer currency's minor-unit scale" })
  amount!: string;

  @ApiProperty({ example: 'USD', description: "The offer's native pricing currency" })
  currency!: string;

  @ApiProperty({ enum: ['LIST', 'SALE'] })
  priceType!: string;

  @ApiProperty({ type: String, nullable: true, example: '119.99', description: 'The live LIST amount when priceType is SALE, for a struck-through price; otherwise null' })
  compareAtAmount!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'When the live SALE ends; null for LIST' })
  saleEndsAt!: string | null;

  @ApiProperty({ example: 'THB' })
  displayCurrency!: string;

  @ApiProperty({ type: String, nullable: true, example: '3440.00', description: 'Null only when no FX row exists for the pair' })
  displayAmount!: string | null;

  @ApiProperty({ type: String, nullable: true, example: '34.40000000', description: 'Null when the display currency is the offer currency, or no FX row exists' })
  fxRate!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  fxAsOf!: string | null;

  @ApiProperty({ type: Boolean, nullable: true, description: 'True when the stored rate is older than FX_STALE_AFTER_HOURS; null when there is no rate' })
  fxStale!: boolean | null;
}

export class EffectivePriceResponseDto {
  @ApiProperty({ type: EffectivePriceDto })
  data!: EffectivePriceDto;
}
