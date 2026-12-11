import { Controller, Get, Headers, Param, Query } from '@nestjs/common';
import { ApiHeader, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiUnprocessableEntityResponse } from '@nestjs/swagger';

import { ApiModuleTag, ErrorEnvelopeDto, SkipJwtAuth } from '@lib/shared';

import { OffersQueryDto, OfferListResponseDto, ProductDetailResponseDto } from './dto/product.dto';
import { ProductsService, type EffectivePriceView } from './products.service';

const iso = (date: Date | null): string | null => (date === null ? null : date.toISOString());
const wirePrice = <T extends EffectivePriceView>(price: T): Omit<T, 'saleEndsAt'> & { saleEndsAt: string | null } => ({ ...price, saleEndsAt: iso(price.saleEndsAt) });

/** api-design/catalog.md. Both routes are PUBLIC; JWT claims are never an input to price resolution. */
@ApiModuleTag('Catalog')
@Controller('catalog/products')
export class ProductsController {
  constructor(private readonly products: ProductsService) {}

  @Get(':productId')
  @SkipJwtAuth()
  @ApiOperation({
    summary: 'Get product detail',
    description:
      'PUBLIC. An ACTIVE product with variants, images and its active offers from eligible sellers. The only prices are `offers[].effectivePrice`, ' +
      'in each offer\'s own currency: there is no `currency` parameter and no FX conversion here.',
  })
  @ApiOkResponse({ type: ProductDetailResponseDto })
  @ApiNotFoundResponse({ type: ErrorEnvelopeDto, description: 'The product does not exist or is not ACTIVE (removed products are not served)' })
  async getProductDetail(@Param('productId') productId: string): Promise<ProductDetailResponseDto> {
    const detail = await this.products.getProductDetail(productId);
    return { data: { ...detail, offers: detail.offers.map((o) => ({ ...o, effectivePrice: wirePrice(o.effectivePrice) })) } };
  }

  @Get(':productId/offers')
  @SkipJwtAuth()
  @ApiOperation({
    summary: 'List the offers of a product',
    description:
      'PUBLIC. Active offers from eligible sellers, cheapest first in the display currency (the first is the default offer; ties by offer id). ' +
      'Display currency: `?currency`, else the Auto rule from `Accept-Language` (ADR-0011), else USD.',
  })
  @ApiHeader({ name: 'Accept-Language', required: false, description: 'Read only when `currency` is absent' })
  @ApiOkResponse({ type: OfferListResponseDto })
  @ApiNotFoundResponse({ type: ErrorEnvelopeDto, description: 'The product does not exist or is not ACTIVE' })
  @ApiUnprocessableEntityResponse({ type: ErrorEnvelopeDto, description: 'Currency not supported' })
  async getProductOffers(
    @Param('productId') productId: string,
    @Query() query: OffersQueryDto,
    @Headers('accept-language') acceptLanguage?: string,
  ): Promise<OfferListResponseDto> {
    const offers = await this.products.getProductOffers(productId, { currency: query.currency, acceptLanguage });
    return {
      data: offers.map((o) => ({
        ...o,
        effectivePrice: { ...wirePrice(o.effectivePrice), fxAsOf: iso(o.effectivePrice.fxAsOf) },
      })),
    };
  }
}
