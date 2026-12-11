import { rankOffers } from './offer-ranking';

const o = (id: string, displayAmount: string | null): { id: string; displayAmount: string | null } => ({ id, displayAmount });

describe('rankOffers', () => {
  it('should put the lowest price first, comparing numbers and not text', () => {
    expect(rankOffers([o('a', '100.00'), o('b', '9.99'), o('c', '25.50')]).map((x) => x.id)).toEqual(['b', 'c', 'a']);
  });

  it('should break an equal price by the lower offer id, whatever the input order', () => {
    const offers = [o('c', '10.00'), o('a', '10.00'), o('b', '10.00')];

    expect(rankOffers(offers).map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect(rankOffers([...offers].reverse()).map((x) => x.id)).toEqual(['a', 'b', 'c']);
  });

  it('should treat 10.0 and 10.00 as the same price', () => {
    expect(rankOffers([o('b', '10.0'), o('a', '10.00')]).map((x) => x.id)).toEqual(['a', 'b']);
  });

  it('should sort offers with no display amount after every priced one, then by id', () => {
    expect(rankOffers([o('a', null), o('z', '999.00'), o('b', null)]).map((x) => x.id)).toEqual(['z', 'a', 'b']);
  });

  it('should not mutate its input', () => {
    const offers = [o('b', '2'), o('a', '1')];

    rankOffers(offers);

    expect(offers.map((x) => x.id)).toEqual(['b', 'a']);
  });

  it('should return an empty list for no offers', () => {
    expect(rankOffers([])).toEqual([]);
  });
});
