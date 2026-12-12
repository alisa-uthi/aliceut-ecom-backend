import { Inject, Injectable } from '@nestjs/common';

import type { OfferSummary, OfferSummaryReader } from '@lib/contracts';

import { CATALOG_REPOSITORY, type ICatalogRepository } from '../../domain/repositories/catalog.repository.interface';
import { readVariantLabel } from '../../domain/services/variant-label';

/**
 * Adapter that lets the cart read offers through the `libs/contracts` port. An offer whose product is not ACTIVE
 * (REMOVED is the product soft delete) is reported REMOVED, whatever the offer row says: a buyer cannot buy it.
 */
@Injectable()
export class OfferSummaryService implements OfferSummaryReader {
  constructor(@Inject(CATALOG_REPOSITORY) private readonly repository: ICatalogRepository) {}

  async findOffers(offerIds: readonly string[]): Promise<Map<string, OfferSummary>> {
    const rows = await this.repository.findOfferSummaries(offerIds);
    return new Map(
      rows.map((r) => [
        r.id,
        {
          offerId: r.id,
          sellerProfileId: r.sellerProfileId,
          nativeCurrencyCode: r.nativeCurrencyCode,
          status: r.productStatus === 'ACTIVE' ? r.status : 'REMOVED',
          productTitle: r.productTitle,
          variantLabel: readVariantLabel(r.variantAttributes),
        },
      ]),
    );
  }
}
