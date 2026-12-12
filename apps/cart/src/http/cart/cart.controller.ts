import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBadRequestResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';

import { ApiModuleTag, CurrentUser, ErrorEnvelopeDto, Roles, RolesGuard } from '@lib/shared';

import { CartService } from './cart.service';
import { AddCartItemDto, CartDto, CartResponseDto, MergeCartDto, MergeResponseDto, UpdateCartItemDto } from './dto/cart.dto';
import type { CartView } from '../../domain/cart-view';

const iso = (date: Date | null): string | null => (date === null ? null : date.toISOString());

/** Date fields to ISO 8601 strings. Money is already a string: the domain renders it with Money.toWire. */
function toWire(view: CartView): CartDto {
  return {
    ...view,
    items: view.items.map((item) => ({
      ...item,
      effectivePrice: item.effectivePrice === null ? null : { ...item.effectivePrice, fxAsOf: iso(item.effectivePrice.fxAsOf) },
      lineTotal: item.lineTotal === null ? null : { ...item.lineTotal, fxAsOf: iso(item.lineTotal.fxAsOf) },
    })),
    groups: view.groups.map((g) => ({ ...g, fxAsOf: iso(g.fxAsOf) })),
    itemSubtotal: { ...view.itemSubtotal, fxAsOf: iso(view.itemSubtotal.fxAsOf) },
    grandTotal: { ...view.grandTotal, fxAsOf: iso(view.grandTotal.fxAsOf) },
    updatedAt: view.updatedAt.toISOString(),
  };
}

const ACCEPT_LANGUAGE = { name: 'Accept-Language', required: false, description: 'Read only when the buyer has no preferred currency (the "Auto" setting, ADR-0011)' } as const;

/**
 * api-design/cart.md. Every route needs a valid access token (the global JwtAuthGuard) whose `roles` claim holds BUYER
 * (RolesGuard, claims only: no table is read). The cart owner is always the token `sub`; no route takes a user id.
 */
@ApiModuleTag('Cart')
@Controller('cart')
@Roles('BUYER')
@UseGuards(RolesGuard)
@ApiBearerAuth()
@ApiUnauthorizedResponse({ type: ErrorEnvelopeDto, description: 'Missing, invalid or expired access token' })
@ApiForbiddenResponse({ type: ErrorEnvelopeDto, description: 'The token has no BUYER role' })
@ApiServiceUnavailableResponse({ type: ErrorEnvelopeDto, description: "A mutation could not get the buyer's lock in time, or the buyer has too many in flight: retry after `Retry-After` seconds" })
export class CartController {
  constructor(private readonly cart: CartService) {}

  @Get()
  @ApiOperation({ summary: 'Get the cart', description: 'BUYER. Prices are resolved live (SALE if live, else LIST) and never stored. Unavailable lines are flagged `stale`, not dropped.' })
  @ApiHeader(ACCEPT_LANGUAGE)
  @ApiOkResponse({ type: CartResponseDto })
  async getCart(@CurrentUser('sub') userId: string, @Headers('accept-language') acceptLanguage?: string): Promise<CartResponseDto> {
    return { data: toWire(await this.cart.getCart(userId, acceptLanguage)) };
  }

  @Post('items')
  @ApiOperation({ summary: 'Add an item', description: 'BUYER. `quantity` is ADDED to the stored quantity of an offer already in the cart. Returns the whole updated cart.' })
  @ApiHeader(ACCEPT_LANGUAGE)
  @ApiCreatedResponse({ type: CartResponseDto })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'Invalid offerId or quantity' })
  @ApiNotFoundResponse({ type: ErrorEnvelopeDto, description: 'OFFER_NOT_FOUND: the offer does not exist, is not ACTIVE, has no live price or its seller is not eligible' })
  @ApiUnprocessableEntityResponse({ type: ErrorEnvelopeDto, description: 'INSUFFICIENT_STOCK (the stored quantity is unchanged) or CART_LIMIT_REACHED (50 distinct offers)' })
  async addItem(@CurrentUser('sub') userId: string, @Body() dto: AddCartItemDto, @Headers('accept-language') acceptLanguage?: string): Promise<CartResponseDto> {
    return { data: toWire(await this.cart.addItem(userId, dto.offerId, dto.quantity, acceptLanguage)) };
  }

  @Patch('items/:cartItemId')
  @HttpCode(200)
  @ApiOperation({ summary: 'Set an item quantity', description: 'BUYER. `quantity` is the absolute new value. Returns the whole updated cart.' })
  @ApiHeader(ACCEPT_LANGUAGE)
  @ApiOkResponse({ type: CartResponseDto })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'Invalid quantity' })
  @ApiNotFoundResponse({ type: ErrorEnvelopeDto, description: 'CART_ITEM_NOT_FOUND: no such item, or it is in another buyer\'s cart' })
  @ApiUnprocessableEntityResponse({ type: ErrorEnvelopeDto, description: 'INSUFFICIENT_STOCK' })
  async updateItem(
    @CurrentUser('sub') userId: string,
    @Param('cartItemId') cartItemId: string,
    @Body() dto: UpdateCartItemDto,
    @Headers('accept-language') acceptLanguage?: string,
  ): Promise<CartResponseDto> {
    return { data: toWire(await this.cart.updateItemQuantity(userId, cartItemId, dto.quantity, acceptLanguage)) };
  }

  @Delete('items/:cartItemId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove an item', description: 'BUYER. 404 when the item is absent or in another buyer\'s cart.' })
  @ApiNoContentResponse()
  @ApiNotFoundResponse({ type: ErrorEnvelopeDto, description: 'CART_ITEM_NOT_FOUND' })
  async removeItem(@CurrentUser('sub') userId: string, @Param('cartItemId') cartItemId: string): Promise<void> {
    await this.cart.removeItem(userId, cartItemId);
  }

  @Delete()
  @HttpCode(204)
  @ApiOperation({ summary: 'Clear the cart', description: 'BUYER. Idempotent: an empty or absent cart is still 204.' })
  @ApiNoContentResponse()
  async clearCart(@CurrentUser('sub') userId: string): Promise<void> {
    await this.cart.clearCart(userId);
  }

  @Post('merge')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Merge the guest cart',
    description:
      'BUYER. Quantities are summed per offer and capped at live stock; the server quantity is never lowered. Every guest item that did not arrive at its requested quantity is in `mergeReport`. ' +
      'Not idempotent by replay: a second identical call sums again (see api-design/cart.md); the client clears its guest cart after a 200.',
  })
  @ApiHeader(ACCEPT_LANGUAGE)
  @ApiOkResponse({ type: MergeResponseDto })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'More than 50 guest items, a non-UUID offerId, or a quantity that is not a positive integer' })
  async mergeCart(@CurrentUser('sub') userId: string, @Body() dto: MergeCartDto, @Headers('accept-language') acceptLanguage?: string): Promise<MergeResponseDto> {
    const { cart, mergeReport } = await this.cart.mergeGuestCart(userId, dto.guestItems, acceptLanguage);
    return { data: { cart: toWire(cart), mergeReport } };
  }
}
