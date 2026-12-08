import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  envelopeOf,
  fxRateUpdated,
  inventoryChanged,
  listingFlagged,
  listingRemoved,
  listingSoftDeleted,
  offerChanged,
  productChanged,
  reservationExpired,
  sellerProfileChanged,
  sellerReinstated,
  sellerSuspended,
  suspensionExpired,
} from '../testing/event-fixtures.testing';
import { RecordingWriter } from '../testing/fake-writer.testing';
import { SEARCH_CONSUMER_GROUPS } from '../testing/search-consumer-groups.testing';

const REPO_ROOT = join(__dirname, '..', '..', '..', '..');
const CONSUMERS_DIR = __dirname;

/** group -> [topic, payload, the writer method it must call]. The matrix: consumer-field-matrix.md section 3. */
const EXPECTED: Record<string, [string, unknown, string]> = {
  'search.product-changed': ['product.changed', productChanged(), 'upsertProduct'],
  'search.offer-changed': ['offer.changed', offerChanged(), 'mergeOffer'],
  'search.inventory-changed': ['inventory.changed', inventoryChanged(), 'setAvailability'],
  'search.reservation-expired': ['inventory.reservation_expired', reservationExpired(), 'setAvailability'],
  'search.seller-suspended': ['seller.suspended', sellerSuspended(), 'setSellerActive'],
  'search.seller-reinstated': ['seller.reinstated', sellerReinstated(), 'setSellerActive'],
  'search.suspension-expired': ['seller.suspension_expired', suspensionExpired(), 'setSellerActive'],
  'search.seller-profile-changed': ['seller.profile_changed', sellerProfileChanged(), 'renameSeller'],
  'search.listing-flagged': ['listing.flagged', listingFlagged(), 'setOfferStatus'],
  'search.listing-removed': ['moderation.listing.removed', listingRemoved(), 'removeOffer'],
  'search.listing-soft-deleted': ['listing.soft_deleted', listingSoftDeleted(), 'removeOffer'],
  'search.fx-rate-updated': ['fx_rate.updated', fxRateUpdated(), 'applyFxRates'],
};

describe('SEARCH_CONSUMER_GROUPS', () => {
  it('should define exactly the groups of EXPECTED, once each', () => {
    expect(SEARCH_CONSUMER_GROUPS.map((g) => g.group).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  // The docs repo is a sibling checkout: skipped where it is absent (CI), enforced on a dev machine.
  const matrixPath = join(REPO_ROOT, '..', 'aliceut-ecom-document', 'phase-1', 'technical-design', 'consumer-field-matrix.md');
  (existsSync(matrixPath) ? it : it.skip)('should list the same group and topic pairs as consumer-field-matrix.md section 3', () => {
    const section = readFileSync(matrixPath, 'utf8').split(/^## 3\./m)[1]?.split(/^## 4\./m)[0] ?? '';
    const rows = [...section.matchAll(/^\| `(search\.[\w-]+)` \| `([\w.]+)` \|/gm)].map((m) => `${m[1]} ${m[2]}`);
    expect(rows.sort()).toEqual(SEARCH_CONSUMER_GROUPS.map((g) => `${g.group} ${g.topic}`).sort());
  });

  it.each(Object.entries(EXPECTED))('%s should consume its topic and make one writer call', async (group, [topic, payload, method]) => {
    const definition = SEARCH_CONSUMER_GROUPS.find((g) => g.group === group);
    expect(definition?.topic).toBe(topic);

    const writer = new RecordingWriter();
    await definition?.handle(envelopeOf(topic, payload), writer);
    expect(writer.calls.map((c) => c.method)).toEqual([method]);
  });

  it('should only have topics that have an Avro schema and a provisioned dead-letter topic', () => {
    const script = readFileSync(join(REPO_ROOT, 'docker', 'kafka', 'create-topics.sh'), 'utf8');
    for (const { group, topic } of SEARCH_CONSUMER_GROUPS) {
      expect(existsSync(join(REPO_ROOT, 'libs', 'contracts', 'avro', `${topic}.avsc`))).toBe(true);
      expect(script).toContain(topic);
      expect(script).toContain(group);
    }
  });
});

// The production entry points are the folders, not SEARCH_CONSUMER_GROUPS (a test list): these checks keep the two in step,
// so a consumer folder that is not in the list (or not provisioned in Kafka) fails CI.
describe('consumer folders', () => {
  const folders = readdirSync(CONSUMERS_DIR).filter((name) => statSync(join(CONSUMERS_DIR, name)).isDirectory() && name !== 'shared');

  it('should have one folder per group, named after the group, each with its own main.ts', () => {
    expect([...folders].sort()).toEqual(SEARCH_CONSUMER_GROUPS.map((g) => g.group.replace(/^search\./, '')).sort());
    for (const folder of folders) {
      expect(existsSync(join(CONSUMERS_DIR, folder, 'main.ts'))).toBe(true);
    }
  });

  it('should provision every folder group and its topic in docker/kafka/create-topics.sh', () => {
    const script = readFileSync(join(REPO_ROOT, 'docker', 'kafka', 'create-topics.sh'), 'utf8');
    for (const folder of folders) {
      const definition = SEARCH_CONSUMER_GROUPS.find((g) => g.group === `search.${folder}`);
      expect(definition).toBeDefined();
      expect(script).toContain(`search.${folder}`);
      expect(script).toContain(definition?.topic ?? '<missing>');
    }
  });
});
