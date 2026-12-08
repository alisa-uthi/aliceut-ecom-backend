import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiUnprocessableEntityResponse } from '@nestjs/swagger';

import { ApiModuleTag, ErrorEnvelopeDto, SkipJwtAuth } from '@lib/shared';

import { EffectivePriceQueryDto, EffectivePriceResponseDto } from './dto/effective-price.dto';
import { GetEffectivePriceHandler, GetEffectivePriceQuery } from './get-effective-price.handler';

/** api-design/pricing.md. Both routes are PUBLIC: a buyer sees prices before signing in. */
@ApiModuleTag('Pricing')
@Controller('pricing')
export class PricingController {
  constructor(private readonly effectivePrice: GetEffectivePriceHandler) {}

  @Get('offers/:offerId/effective-price')
  @SkipJwtAuth()
  @ApiOperation({
    summary: 'Resolve the effective price of an offer',
    description:
      'PUBLIC. A live SALE wins over LIST. The `currency` query parameter only chooses the display currency: ' +
      'an offer has one pricing currency, so it plays no part in choosing the price row.',
  })
  @ApiOkResponse({ type: EffectivePriceResponseDto })
  @ApiNotFoundResponse({ type: ErrorEnvelopeDto, description: 'The offer does not exist or is not ACTIVE' })
  @ApiUnprocessableEntityResponse({ type: ErrorEnvelopeDto, description: 'Currency not supported, or the offer has no active price' })
  async getEffectivePrice(@Param('offerId') offerId: string, @Query() query: EffectivePriceQueryDto): Promise<EffectivePriceResponseDto> {
    const price = await this.effectivePrice.execute(new GetEffectivePriceQuery(offerId, query.currency));
    return {
      data: {
        ...price,
        saleEndsAt: price.saleEndsAt === null ? null : price.saleEndsAt.toISOString(),
        fxAsOf: price.fxAsOf === null ? null : price.fxAsOf.toISOString(),
      },
    };
  }
}
