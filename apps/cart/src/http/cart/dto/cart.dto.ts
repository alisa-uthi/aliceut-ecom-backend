import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsInt, IsUUID, Max, Min, ValidateNested } from 'class-validator';

import { MAX_DISTINCT_OFFERS, MAX_REQUEST_QUANTITY } from '../../../domain/cart-rules';

/** `quantity` is validated as a positive integer: a JSON `1.5`, `0`, a negative or a string is a 400. */
export class AddCartItemDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  offerId!: string;

  @ApiProperty({ type: 'integer', example: 1, minimum: 1, maximum: MAX_REQUEST_QUANTITY, description: 'The amount ADDED; an offer already in the cart is incremented, not replaced' })
  @IsInt()
  @Min(1)
  @Max(MAX_REQUEST_QUANTITY)
  quantity!: number;
}

export class UpdateCartItemDto {
  @ApiProperty({ type: 'integer', example: 3, minimum: 1, maximum: MAX_REQUEST_QUANTITY, description: 'The absolute new quantity, not a delta' })
  @IsInt()
  @Min(1)
  @Max(MAX_REQUEST_QUANTITY)
  quantity!: number;
}

export class GuestItemDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  offerId!: string;

  @ApiProperty({ type: 'integer', example: 1, minimum: 1, maximum: MAX_REQUEST_QUANTITY })
  @IsInt()
  @Min(1)
  @Max(MAX_REQUEST_QUANTITY)
  quantity!: number;
}

export class MergeCartDto {
  @ApiProperty({ type: [GuestItemDto], maxItems: MAX_DISTINCT_OFFERS, description: 'The guest localStorage cart. An empty list is a valid no-op.' })
  @IsArray()
  @ArrayMaxSize(MAX_DISTINCT_OFFERS)
  @ValidateNested({ each: true })
  @Type(() => GuestItemDto)
  guestItems!: GuestItemDto[];
}

export class CartEffectivePriceDto {
  @ApiProperty({ example: '99.99', description: "Unit price in the offer's currency, at that currency's minor-unit scale" })
  amount!: string;

  @ApiProperty({ example: 'USD' })
  currency!: string;

  @ApiProperty({ enum: ['LIST', 'SALE'] })
  priceType!: string;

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

export class CartLineTotalDto {
  @ApiProperty({ example: '199.98' })
  amount!: string;

  @ApiProperty({ example: 'USD' })
  currency!: string;

  @ApiProperty({ type: String, nullable: true, example: '6880.00' })
  displayAmount!: string | null;

  @ApiProperty({ example: 'THB' })
  displayCurrency!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  fxAsOf!: string | null;

  @ApiProperty({ type: Boolean, nullable: true })
  fxStale!: boolean | null;
}

export class CartItemDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  offerId!: string;

  @ApiProperty()
  productTitle!: string;

  @ApiProperty({ type: String, nullable: true })
  variantLabel!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  sellerId!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Null when the seller is not eligible' })
  sellerName!: string | null;

  @ApiProperty({ type: 'integer', example: 2 })
  quantity!: number;

  @ApiProperty({ type: CartEffectivePriceDto, nullable: true, description: 'Null only when the offer has no live price' })
  effectivePrice!: CartEffectivePriceDto | null;

  @ApiProperty({ type: CartLineTotalDto, nullable: true, description: 'unitPrice x quantity, computed on the server' })
  lineTotal!: CartLineTotalDto | null;

  @ApiProperty({ type: 'integer', example: 10, description: 'on_hand - reserved; 0 when the offer has no stock row' })
  availableQty!: number;

  @ApiProperty({ enum: ['ACTIVE', 'INACTIVE', 'REMOVED', 'FLAGGED'] })
  offerStatus!: string;

  @ApiProperty({ description: 'True when the line cannot be bought: shown as "Unavailable", excluded from groups and totals, skipped by checkout' })
  stale!: boolean;

  @ApiProperty({ type: String, nullable: true, enum: ['OFFER_INACTIVE', 'OFFER_REMOVED', 'OFFER_FLAGGED', 'SELLER_INELIGIBLE', 'NO_PRICE'] })
  unavailableReason!: string | null;
}

export class CartGroupDto {
  @ApiProperty({ format: 'uuid' })
  sellerId!: string;

  @ApiProperty()
  sellerName!: string;

  @ApiProperty({ example: 'USD' })
  currency!: string;

  @ApiProperty({ type: [String], format: 'uuid' })
  cartItemIds!: string[];

  @ApiProperty({ example: '199.98', description: "Sum of the group's line totals in the group's own currency" })
  subtotal!: string;

  @ApiProperty({ type: String, nullable: true, example: '6880.00', description: 'Null when no FX row exists for the pair' })
  displaySubtotal!: string | null;

  @ApiProperty({ example: 'THB' })
  displayCurrency!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  fxAsOf!: string | null;

  @ApiProperty({ type: Boolean, nullable: true })
  fxStale!: boolean | null;
}

export class CartTotalDto {
  @ApiProperty({ example: '6880.00' })
  displayAmount!: string;

  @ApiProperty({ example: 'THB' })
  displayCurrency!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'The oldest rate timestamp among the constituent groups' })
  fxAsOf!: string | null;

  @ApiProperty({ type: Boolean, nullable: true })
  fxStale!: boolean | null;

  @ApiProperty({ description: 'False when a group could not be converted: the amount then covers only the convertible groups' })
  complete!: boolean;
}

export class CartConstantTotalDto {
  @ApiProperty({ example: '0.00' })
  displayAmount!: string;

  @ApiProperty({ example: 'THB' })
  displayCurrency!: string;
}

export class CartDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'THB' })
  displayCurrency!: string;

  @ApiProperty({ type: [CartItemDto] })
  items!: CartItemDto[];

  @ApiProperty({ type: [CartGroupDto] })
  groups!: CartGroupDto[];

  @ApiProperty({ type: CartTotalDto })
  itemSubtotal!: CartTotalDto;

  @ApiProperty({ type: CartConstantTotalDto, description: 'Structural zero in V1' })
  shippingTotal!: CartConstantTotalDto;

  @ApiProperty({ type: CartConstantTotalDto, description: 'Structural zero in V1' })
  taxTotal!: CartConstantTotalDto;

  @ApiProperty({ type: CartTotalDto })
  grandTotal!: CartTotalDto;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: string;
}

export class CartResponseDto {
  @ApiProperty({ type: CartDto })
  data!: CartDto;
}

export class CappedItemDto {
  @ApiProperty({ format: 'uuid' })
  offerId!: string;

  @ApiProperty()
  productTitle!: string;

  @ApiProperty({ type: 'integer', example: 5 })
  requestedQty!: number;

  @ApiProperty({ type: 'integer', example: 3 })
  appliedQty!: number;
}

export class SkippedItemDto {
  @ApiProperty({ format: 'uuid' })
  offerId!: string;

  @ApiProperty({ type: String, nullable: true, description: 'Null when the offer does not exist' })
  productTitle!: string | null;

  @ApiProperty({ enum: ['OFFER_UNAVAILABLE', 'OUT_OF_STOCK', 'CART_LIMIT_REACHED'] })
  reason!: string;
}

export class MergeReportDto {
  @ApiProperty({ type: 'integer', example: 2, description: 'Guest offers that were not in the cart and now are' })
  addedCount!: number;

  @ApiProperty({ type: [CappedItemDto] })
  cappedItems!: CappedItemDto[];

  @ApiProperty({ type: [SkippedItemDto] })
  skippedItems!: SkippedItemDto[];
}

export class MergeDataDto {
  @ApiProperty({ type: CartDto })
  cart!: CartDto;

  @ApiProperty({ type: MergeReportDto })
  mergeReport!: MergeReportDto;
}

export class MergeResponseDto {
  @ApiProperty({ type: MergeDataDto })
  data!: MergeDataDto;
}
