import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

import { PaginationQueryDto } from '@lib/shared';

/** Query of GET /search/products. Filters and sorts arrive with #242 and #243. */
export class ProductSearchQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ example: 'sony headphones', description: 'Full-text query over title, brand and description, typo tolerant. Empty or absent lists every eligible product.' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  q?: string | undefined;

  @ApiPropertyOptional({ example: 'USD', default: 'USD', description: 'Display currency for the converted price fields.' })
  @IsOptional()
  @IsString()
  // Shape only. Whether sellers may price in it is a 422 from pricing, as on effective-price.
  @Matches(/^[A-Z]{3}$/, { message: 'currency must be a three-letter ISO 4217 code' })
  currency?: string | undefined;
}

export class ProductImageDto {
  @ApiProperty() storageKey!: string;
}

export class LowestOfferDto {
  @ApiProperty({ format: 'uuid' }) offerId!: string;
  @ApiProperty({ example: '99.99', description: "The offer's price in its native currency" }) amount!: string;
  @ApiProperty({ example: 'USD' }) currency!: string;
  @ApiProperty({ enum: ['LIST', 'SALE'] }) priceType!: string;
  @ApiProperty({ type: String, nullable: true, example: '119.99' }) compareAtAmount!: string | null;
  @ApiProperty({ type: String, nullable: true, example: '3440.00', description: 'Null only when no FX row exists for the pair' }) displayAmount!: string | null;
  @ApiProperty({ example: 'THB' }) displayCurrency!: string;
  @ApiProperty({ type: String, nullable: true, example: '34.40000000' }) fxRate!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) fxAsOf!: string | null;
  @ApiProperty({ type: Boolean, nullable: true }) fxStale!: boolean | null;
}

export class ProductSearchResultDto {
  @ApiProperty({ format: 'uuid' }) productId!: string;
  @ApiProperty() title!: string;
  @ApiProperty() brand!: string;
  @ApiProperty({ format: 'uuid' }) categoryId!: string;
  @ApiProperty({ type: [String], example: ['electronics', 'cameras'], description: 'Category slugs, ancestor to leaf (ADR-0005)' }) categoryPath!: string[];
  @ApiProperty({ type: [ProductImageDto] }) images!: ProductImageDto[];
  @ApiProperty({ type: LowestOfferDto }) lowestOffer!: LowestOfferDto;
  @ApiProperty() inStock!: boolean;
  @ApiProperty({ example: 1.234, description: 'Relevance score. Not money.' }) score!: number;
}

export class SearchMetaDto {
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
  @ApiProperty() hasMore!: boolean;
}

export class ProductSearchResponseDto {
  @ApiProperty({ type: [ProductSearchResultDto] }) data!: ProductSearchResultDto[];
  @ApiProperty({ type: SearchMetaDto }) meta!: SearchMetaDto;
}
