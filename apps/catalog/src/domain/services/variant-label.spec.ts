import { readVariantLabel } from './variant-label';

describe('readVariantLabel', () => {
  it('should read attributes.variantLabel', () => {
    expect(readVariantLabel({ variantLabel: 'Black / M', color: 'black' })).toBe('Black / M');
  });

  it.each([[{}], [{ variantLabel: '' }], [{ variantLabel: '   ' }], [{ variantLabel: 5 }], [null], [undefined], ['x'], [[]]])(
    'should be null for %j',
    (attributes) => {
      expect(readVariantLabel(attributes)).toBeNull();
    },
  );
});
