import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength, Validate, ValidatorConstraint, type ValidationArguments, type ValidatorConstraintInterface } from 'class-validator';
import Decimal from 'decimal.js';

import { PaginationQueryDto } from '@lib/shared';

import { PRODUCT_SORTS, type ProductSortBy } from '../product-search.query';

/** Plain non-negative decimal text with at most 4 decimals (NUMERIC(19,4)); never a JS number. */
const PRICE_BOUND = /^\d{1,15}(\.\d{1,4})?$/;

/** priceMin must not exceed priceMax; compared as decimals, never as numbers. */
@ValidatorConstraint({ name: 'priceMinNotAbovePriceMax', async: false })
class PriceMinNotAbovePriceMax implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    const { priceMin, priceMax } = args.object as { priceMin?: string; priceMax?: string };
    if (priceMin === undefined || priceMax === undefined || !PRICE_BOUND.test(priceMin) || !PRICE_BOUND.test(priceMax)) {
      return true; // the shape checks report those
    }
    return new Decimal(priceMin).lte(priceMax);
  }

  defaultMessage(): string {
    return 'priceMin must not be greater than priceMax';
  }
}

/** Query of GET /search/products: keyword, filters (combined with AND), sort and cursor pagination. There is no rating filter (FR-B-03). */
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

  @ApiPropertyOptional({ example: 'cameras', description: 'Category slug, subcategories included: matches every product whose category path contains it (ADR-0005).' })
  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9]+(-[a-z0-9]+)*$/, { message: 'category must be a category slug' })
  @MaxLength(100)
  category?: string | undefined;

  @ApiPropertyOptional({ example: '10.00', description: 'Minimum price in `currency`, a decimal string. Applies to the product-level lowest-offer price (ADR-0036), not to every offer.' })
  @IsOptional()
  @IsString()
  @Matches(PRICE_BOUND, { message: 'priceMin must be a non-negative decimal string with at most 4 decimals' })
  priceMin?: string | undefined;

  @ApiPropertyOptional({ example: '500.00', description: 'Maximum price in `currency`, a decimal string. Applies to the product-level lowest-offer price (ADR-0036), not to every offer.' })
  @IsOptional()
  @IsString()
  @Matches(PRICE_BOUND, { message: 'priceMax must be a non-negative decimal string with at most 4 decimals' })
  @Validate(PriceMinNotAbovePriceMax)
  priceMax?: string | undefined;

  @ApiPropertyOptional({ type: Boolean, example: true, description: 'Only products whose lowest-offer rollup is in stock (`in_stock`, ADR-0036): true when any ACTIVE offer of an active seller has stock.' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (value === 'true' ? true : value === 'false' ? false : value))
  @IsBoolean({ message: 'inStock must be true or false' })
  inStock?: boolean | undefined;

  @ApiPropertyOptional({ enum: PRODUCT_SORTS, default: 'relevance', description: 'Price sorts order by the product-level lowest-offer price in `currency` (ADR-0036); products with no price in it are left out. Non-relevance sorts return score 0.' })
  @IsOptional()
  @IsIn(PRODUCT_SORTS, { message: `sortBy must be one of: ${PRODUCT_SORTS.join(', ')}` })
  sortBy?: ProductSortBy | undefined;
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

export class CategoryFacetDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ example: 'cameras', description: 'The value the `category` filter takes' }) slug!: string;
  @ApiProperty({ example: 'cameras', description: 'Display label; the index holds slugs only, so it repeats the slug. Resolve names from GET /catalog/categories by id.' }) name!: string;
  @ApiProperty({ example: 12 }) count!: number;
}

export class PriceRangeFacetDto {
  @ApiProperty({ type: String, nullable: true, example: '9.99', description: 'Lowest price in `currency` (USD, the index base) over the matching products' }) min!: string | null;
  @ApiProperty({ type: String, nullable: true, example: '999.00' }) max!: string | null;
  @ApiProperty({ example: 'USD' }) currency!: string;
  @ApiProperty({ type: String, nullable: true, example: '344.00', description: 'Null together with displayMax when no product has a price in the display currency' }) displayMin!: string | null;
  @ApiProperty({ type: String, nullable: true, example: '34400.00' }) displayMax!: string | null;
  @ApiProperty({ example: 'THB' }) displayCurrency!: string;
}

export class SearchFacetsDto {
  @ApiProperty({ type: [CategoryFacetDto], description: 'Leaf categories (each product counts under its own category), while the `category` filter includes subcategories. Counts ignore the category filter itself so siblings stay selectable.' }) categories!: CategoryFacetDto[];
  @ApiProperty({ type: PriceRangeFacetDto, description: 'Bounds ignore the price filter itself' }) priceRange!: PriceRangeFacetDto;
}

export class ProductSearchResponseDto {
  @ApiProperty({ type: [ProductSearchResultDto] }) data!: ProductSearchResultDto[];
  @ApiPropertyOptional({ type: SearchFacetsDto, description: 'First page only: omitted when a `cursor` is sent.' }) facets?: SearchFacetsDto;
  @ApiProperty({ type: SearchMetaDto }) meta!: SearchMetaDto;
}
