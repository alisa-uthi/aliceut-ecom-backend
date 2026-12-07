import { Controller, Get, Query } from '@nestjs/common';
import { ApiBadRequestResponse, ApiOkResponse, ApiOperation, ApiServiceUnavailableResponse, ApiUnprocessableEntityResponse } from '@nestjs/swagger';

import { ApiModuleTag, ErrorEnvelopeDto, SkipJwtAuth } from '@lib/shared';

import { ProductSearchService } from '../product-search.service';
import { ProductSearchQueryDto, ProductSearchResponseDto } from './dto/product-search.dto';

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
      'PUBLIC. Keyword search over title, brand and description with typo tolerance, most relevant first. ' +
      'Cursor paginated with `limit` and `cursor`; no total is returned.',
  })
  @ApiOkResponse({ type: ProductSearchResponseDto })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'Invalid parameter, or a cursor from a different query' })
  @ApiUnprocessableEntityResponse({ type: ErrorEnvelopeDto, description: 'Display currency not supported' })
  @ApiServiceUnavailableResponse({ type: ErrorEnvelopeDto, description: 'Search is temporarily unavailable' })
  async searchProducts(@Query() query: ProductSearchQueryDto): Promise<ProductSearchResponseDto> {
    const page = await this.search.searchProducts({
      q: query.q,
      currency: query.currency ?? DEFAULT_DISPLAY_CURRENCY,
      limit: query.effectiveLimit,
      cursor: query.cursor,
    });
    return {
      data: page.data.map((row) => ({ ...row, lowestOffer: { ...row.lowestOffer, fxAsOf: row.lowestOffer.fxAsOf === null ? null : row.lowestOffer.fxAsOf.toISOString() } })),
      meta: page.meta,
    };
  }
}
