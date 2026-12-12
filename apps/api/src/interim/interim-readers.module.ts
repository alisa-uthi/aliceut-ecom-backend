import { Injectable, Module } from '@nestjs/common';
import { DataSource } from 'typeorm';

import {
  IDENTITY_BUYER_PREFERENCE_READER,
  INVENTORY_STOCK_READER,
  SELLER_CLAIMS_READER,
  SELLER_DIRECTORY,
  type BuyerPreferenceReader,
  type EligibleSeller,
  type SellerClaimsReader,
  type SellerClaimsStatus,
  type SellerDirectory,
  type StockReader,
} from '@lib/contracts';

/*
 * REMOVAL CONDITION: delete this whole file once `apps/seller` and `apps/inventory` each export a module that
 * provides SELLER_DIRECTORY, SELLER_CLAIMS_READER and INVENTORY_STOCK_READER (libs/contracts), and `apps/identity` exports
 * a module that provides IDENTITY_BUYER_PREFERENCE_READER, and bind those modules in app.module.ts in place of
 * InterimReadersModule. Until then these are the only cross-schema reads made on catalog's, identity's and cart's behalf.
 */

/**
 * INTERIM adapter. The seller and inventory domain apps do not exist yet, so nothing else can implement the
 * `SELLER_DIRECTORY` port. This reads `seller.seller_profile` directly, on behalf of catalog, from the
 * composition root. Delete it when `apps/seller` exports a module that provides the token.
 * Eligibility is api-design/catalog.md "Seller eligibility": kyc_status APPROVED and suspension_status ACTIVE.
 */
@Injectable()
export class InterimSellerDirectory implements SellerDirectory {
  constructor(private readonly dataSource: DataSource) {}

  async findEligibleSellers(sellerIds: readonly string[]): Promise<EligibleSeller[]> {
    if (sellerIds.length === 0) {
      return [];
    }
    const rows = await this.dataSource.query<Array<{ id: string; business_name: string }>>(
      "SELECT id, business_name FROM seller.seller_profile WHERE id = ANY($1::uuid[]) AND kyc_status = 'APPROVED' AND suspension_status = 'ACTIVE'",
      [[...sellerIds]],
    );
    return rows.map((r) => ({ sellerId: r.id, businessName: r.business_name }));
  }
}

/** INTERIM adapter for the `INVENTORY_STOCK_READER` port: reads `inventory.stock` until `apps/inventory` exists. */
@Injectable()
export class InterimStockReader implements StockReader {
  constructor(private readonly dataSource: DataSource) {}

  async getAvailableQuantities(offerIds: readonly string[]): Promise<Map<string, number>> {
    if (offerIds.length === 0) {
      return new Map();
    }
    const rows = await this.dataSource.query<Array<{ offer_id: string; available_qty: number }>>(
      'SELECT offer_id, on_hand_qty - reserved_qty AS available_qty FROM inventory.stock WHERE offer_id = ANY($1::uuid[])',
      [[...offerIds]],
    );
    return new Map(rows.map((r) => [r.offer_id, r.available_qty]));
  }
}

/** INTERIM adapter for the `SELLER_CLAIMS_READER` port (identity embeds the standing in the access token): reads `seller.seller_profile` until `apps/seller` exists. */
@Injectable()
export class InterimSellerClaimsReader implements SellerClaimsReader {
  constructor(private readonly dataSource: DataSource) {}

  async findByUserId(userId: string): Promise<SellerClaimsStatus | null> {
    const rows = await this.dataSource.query<Array<{ kyc_status: string; suspension_status: string }>>(
      'SELECT kyc_status, suspension_status FROM seller.seller_profile WHERE user_id = $1',
      [userId],
    );
    const row = rows[0];
    return row === undefined ? null : { kycStatus: row.kyc_status, suspensionStatus: row.suspension_status };
  }
}

/**
 * INTERIM adapter for the `IDENTITY_BUYER_PREFERENCE_READER` port: reads `identity.user.preferred_currency` on behalf of the
 * cart (api-design/cart.md "Display currency"). `apps/identity` exports no module that provides the port yet. Delete this
 * adapter when it does. An unknown user reads as null ("Auto").
 */
@Injectable()
export class InterimBuyerPreferenceReader implements BuyerPreferenceReader {
  constructor(private readonly dataSource: DataSource) {}

  async getPreferredCurrency(userId: string): Promise<string | null> {
    const rows = await this.dataSource.query<Array<{ preferred_currency: string | null }>>('SELECT preferred_currency FROM identity."user" WHERE id = $1', [userId]);
    return rows[0]?.preferred_currency ?? null;
  }
}

@Module({
  providers: [
    InterimBuyerPreferenceReader,
    { provide: IDENTITY_BUYER_PREFERENCE_READER, useExisting: InterimBuyerPreferenceReader },
    InterimSellerDirectory,
    InterimSellerClaimsReader,
    { provide: SELLER_CLAIMS_READER, useExisting: InterimSellerClaimsReader },
    InterimStockReader,
    { provide: SELLER_DIRECTORY, useExisting: InterimSellerDirectory },
    { provide: INVENTORY_STOCK_READER, useExisting: InterimStockReader },
  ],
  exports: [SELLER_DIRECTORY, INVENTORY_STOCK_READER, SELLER_CLAIMS_READER, IDENTITY_BUYER_PREFERENCE_READER],
})
export class InterimReadersModule {}
