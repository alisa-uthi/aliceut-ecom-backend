import { isUuid, uuidv7 } from './uuid';

describe('uuidv7', () => {
  it('should return a version 7 UUID', () => {
    expect(uuidv7()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('should return distinct values on every call', () => {
    expect(new Set(Array.from({ length: 100 }, () => uuidv7())).size).toBe(100);
  });
});

describe('isUuid', () => {
  it.each([
    uuidv7(),
    '550e8400-e29b-41d4-a716-446655440000',
    '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
    '6BA7B810-9DAD-11D1-80B4-00C04FD430C8',
  ])('should accept a UUID of any version: %s', (value) => {
    expect(isUuid(value)).toBe(true);
  });

  it.each(['', 'abc-123', '00000000-0000-0000-0000-000000000000', '550e8400e29b41d4a716446655440000', 'x'.repeat(40), 42, null, undefined])(
    'should reject %p',
    (value) => {
      expect(isUuid(value)).toBe(false);
    },
  );
});
