import { Controller, Get, Query } from '@nestjs/common';
import { ApiBadRequestResponse, ApiOkResponse, ApiOperation, ApiServiceUnavailableResponse, ApiUnprocessableEntityResponse } from '@nestjs/swagger';

import { ApiModuleTag, ErrorEnvelopeDto, SkipJwtAuth } from '@lib/shared';

import { ProductSearchQueryDto, ProductSearchResponseDto } from './dto/product-search.dto';
import { ProductSearchService } from './product-search.service';

const DEFAULT_DISPLAY_CURRENCY = 'USD';

/** api-design/search.md. PUBLIC: a buyer searches before signing in. */
@ApiModuleTag('Search')
@Controller('search')
export class SearchController {
  constructor(private readonly search: ProductSearchService) {}

  @Get('products')
  @SkipJwtAuth()
  @ApiOperation({
    summary: 'Search products',
    description:
      'PUBLIC. Keyword search over title, brand and description with typo tolerance. Filters (category slug, price range in `currency`, inStock) combine with AND; ' +
      '`sortBy` is relevance (default), priceAsc, priceDesc or newest. Facets (category and price range) are returned on the first page only, not when a `cursor` is sent. ' +
      'inStock and the price filter and sorts apply to the product-level lowest-offer rollup (ADR-0036), not to every offer. ' +
      'Cursor paginated with `limit` and `cursor`; no total is returned.',
  })
  @ApiOkResponse({ type: ProductSearchResponseDto })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'Invalid parameter, or a cursor from a different query' })
  @ApiUnprocessableEntityResponse({ type: ErrorEnvelopeDto, description: 'Display currency not supported' })
  @ApiServiceUnavailableResponse({ type: ErrorEnvelopeDto, description: 'Search is temporarily unavailable' })
  async searchProducts(@Query() query: ProductSearchQueryDto): Promise<ProductSearchResponseDto> {
    const page = await this.search.searchProducts({
      q: query.q,
      category: query.category,
      priceMin: query.priceMin,
      priceMax: query.priceMax,
      inStock: query.inStock,
      sortBy: query.sortBy,
      currency: query.currency ?? DEFAULT_DISPLAY_CURRENCY,
      limit: query.effectiveLimit,
      cursor: query.cursor,
    });
    return {
      data: page.data.map((row) => ({ ...row, lowestOffer: { ...row.lowestOffer, fxAsOf: row.lowestOffer.fxAsOf === null ? null : row.lowestOffer.fxAsOf.toISOString() } })),
      ...(page.facets === undefined ? {} : { facets: page.facets }),
      meta: page.meta,
    };
  }
}
