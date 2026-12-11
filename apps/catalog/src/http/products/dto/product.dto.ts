import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, Matches } from 'class-validator';

/** Query of GET /catalog/products/:productId/offers. */
export class OffersQueryDto {
  @ApiProperty({
    required: false,
    example: 'THB',
    description:
      "The buyer's display currency. When absent the Auto rule applies (ADR-0011, ADR-0019): the currency of the highest-ranked `Accept-Language` locale, or USD.",
  })
  @IsOptional()
  // Case-insensitive on input: `thb` is read as THB. Anything that is not three letters stays a 400.
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.toUpperCase() : value))
  @IsString()
  // Shape only. Whether the code is a currency sellers may price in is a 422 from pricing, per the spec.
  @Matches(/^[A-Z]{3}$/, { message: 'currency must be a three-letter ISO 4217 code' })
  currency?: string | undefined;
}

export class VariantDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  sku!: string;

  @ApiProperty({ type: 'object', additionalProperties: true, example: { variantLabel: 'Black / M', color: 'black' } })
  attributes!: Record<string, unknown>;
}

export class ImageDto {
  @ApiProperty({ description: 'An object key, never a URL (ADR-0003)' })
  storageKey!: string;

  @ApiProperty({ type: String, nullable: true })
  altText!: string | null;

  @ApiProperty()
  position!: number;
}

export class EffectivePriceDto {
  @ApiProperty({ example: '99.99', description: "Amount at the offer currency's minor-unit scale" })
  amount!: string;

  @ApiProperty({ example: 'USD', description: "The offer's native pricing currency" })
  currency!: string;

  @ApiProperty({ enum: ['LIST', 'SALE'] })
  priceType!: string;

  @ApiProperty({ type: String, nullable: true, example: '119.99', description: 'The live LIST amount when priceType is SALE; otherwise null' })
  compareAtAmount!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  saleEndsAt!: string | null;
}

export class DisplayPriceDto extends EffectivePriceDto {
  @ApiProperty({ type: String, nullable: true, example: '3440.00', description: 'Null only when no FX row exists for the pair' })
  displayAmount!: string | null;

  @ApiProperty({ example: 'THB' })
  displayCurrency!: string;

  @ApiProperty({ type: String, nullable: true, example: '34.40000000' })
  fxRate!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  fxAsOf!: string | null;

  @ApiProperty({ type: Boolean, nullable: true })
  fxStale!: boolean | null;
}

export class DetailOfferDto {
  @ApiProperty({ format: 'uuid' })
  offerId!: string;

  @ApiProperty({ format: 'uuid' })
  sellerId!: string;

  @ApiProperty({ example: 'Acme Store', description: "The seller's business name" })
  sellerName!: string;

  @ApiProperty({ format: 'uuid', description: 'Never null: every offer references a variant (ADR-0013)' })
  variantId!: string;

  @ApiProperty({ type: String, nullable: true, description: "Read from the variant's attributes.variantLabel (ADR-0002)" })
  variantLabel!: string | null;

  @ApiProperty({ type: EffectivePriceDto })
  effectivePrice!: EffectivePriceDto;

  @ApiProperty({ example: 42, description: 'on_hand - reserved; 0 when the offer has no stock row' })
  availableQty!: number;

  @ApiProperty({ example: 'ACTIVE' })
  status!: string;
}

export class ProductDetailDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  title!: string;

  @ApiProperty({ type: String, nullable: true })
  brand!: string | null;

  @ApiProperty({ type: String, nullable: true })
  description!: string | null;

  @ApiProperty({ format: 'uuid' })
  categoryId!: string;

  @ApiProperty({ example: 'ACTIVE' })
  status!: string;

  @ApiProperty({ type: 'object', additionalProperties: true })
  attributes!: Record<string, unknown>;

  @ApiProperty({ type: [VariantDto] })
  variants!: VariantDto[];

  @ApiProperty({ type: [ImageDto] })
  images!: ImageDto[];

  @ApiProperty({ type: [DetailOfferDto], description: 'The only place a price appears in this response' })
  offers!: DetailOfferDto[];
}

export class ProductDetailResponseDto {
  @ApiProperty({ type: ProductDetailDto })
  data!: ProductDetailDto;
}

export class ListedOfferDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  sellerId!: string;

  @ApiProperty()
  sellerName!: string;

  @ApiProperty({ format: 'uuid' })
  variantId!: string;

  @ApiProperty({ example: 'ACTIVE' })
  status!: string;

  @ApiProperty({ type: DisplayPriceDto })
  effectivePrice!: DisplayPriceDto;

  @ApiProperty({ example: 10 })
  availableQty!: number;
}

export class OfferListResponseDto {
  @ApiProperty({
    type: [ListedOfferDto],
    description: 'Cheapest first in the display currency: the first element is the default offer. Equal prices, and offers with no FX rate, are ordered by offer id.',
  })
  data!: ListedOfferDto[];
}
