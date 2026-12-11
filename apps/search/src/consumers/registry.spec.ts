import { findSearchConsumer, SEARCH_CONSUMERS } from './registry';

describe('findSearchConsumer', () => {
  it('should return the consumer registered under the group name', () => {
    const found = findSearchConsumer('search.offer-changed');
    expect(found.group).toBe('search.offer-changed');
    expect(found.topic).toBe('offer.changed');
  });

  it.each([undefined, '', 'search.nope'])('should throw listing every valid group for %p', (name) => {
    expect(() => findSearchConsumer(name)).toThrow(/^Unknown CONSUMER_GROUP ".*"\. Set it to one of: search\.product-changed, /);
    expect(() => findSearchConsumer(name)).toThrow(SEARCH_CONSUMERS[SEARCH_CONSUMERS.length - 1]?.group ?? '');
  });
});
