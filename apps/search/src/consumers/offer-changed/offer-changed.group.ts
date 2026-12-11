import type { OfferChangedPayload } from '@lib/contracts';

import { handleOfferChanged } from './offer-changed.handler';
import { defineSearchConsumer } from '../search-consumer';

/** search.offer-changed reads offer.changed. */
export const offerChangedGroup = defineSearchConsumer<OfferChangedPayload>('search.offer-changed', 'offer.changed', (event, writer) => handleOfferChanged(event, writer));
