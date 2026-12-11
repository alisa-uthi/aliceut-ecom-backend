import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { ProductSearchQueryDto } from './product-search.dto';

async function errorsOf(query: Record<string, unknown>): Promise<string[]> {
  const errors = await validate(plainToInstance(ProductSearchQueryDto, query), { whitelist: true, forbidNonWhitelisted: true });
  return errors.map((e) => e.property);
}

describe('ProductSearchQueryDto', () => {
  it('should accept every filter and sort together, inStock as the string the query carries', async () => {
    const dto = plainToInstance(ProductSearchQueryDto, { q: 'a', category: 'cameras', priceMin: '10', priceMax: '99.9900', currency: 'THB', inStock: 'true', sortBy: 'priceDesc' });

    expect(await validate(dto)).toEqual([]);
    expect(dto.inStock).toBe(true);
  });

  it('should accept no filter and no sort', async () => {
    expect(await errorsOf({})).toEqual([]);
  });

  it.each(['rating', 'price_asc', '', 'PRICEASC'])('should reject sortBy=%p', async (sortBy) => {
    expect(await errorsOf({ sortBy })).toEqual(['sortBy']);
  });

  it.each(['abc', '1,5', '-1', '1e3', '1.23456', '', ' 5'])('should reject priceMin=%p as not a decimal string', async (priceMin) => {
    expect(await errorsOf({ priceMin })).toEqual(['priceMin']);
  });

  it('should reject priceMin above priceMax, comparing decimals not strings', async () => {
    expect(await errorsOf({ priceMin: '100', priceMax: '99.99' })).toEqual(['priceMax']);
    expect(await errorsOf({ priceMin: '9', priceMax: '10' })).toEqual([]);
    expect(await errorsOf({ priceMin: '10.0', priceMax: '10' })).toEqual([]);
  });

  it.each(['yes', '1', 'TRUE', ''])('should reject inStock=%p', async (inStock) => {
    expect(await errorsOf({ inStock })).toEqual(['inStock']);
  });

  it('should treat inStock=false as a valid false', async () => {
    const dto = plainToInstance(ProductSearchQueryDto, { inStock: 'false' });

    expect(await validate(dto)).toEqual([]);
    expect(dto.inStock).toBe(false);
  });

  it.each(['Cameras', 'a b', 'a/b', "a'}", 'x'.repeat(101)])('should reject category=%p as not a slug', async (category) => {
    expect(await errorsOf({ category })).toEqual(['category']);
  });

  it('should reject a rating filter: no minRating parameter exists', async () => {
    expect(await errorsOf({ minRating: '4' })).toEqual(['minRating']);
  });
});
