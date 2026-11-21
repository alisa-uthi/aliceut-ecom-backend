import { buildSanitizer, DEFAULT_SENSITIVE_KEYS, normalizeKey, parseSensitiveKeys, REDACTED } from './log-sanitizer';

const sanitize = buildSanitizer(new Set(DEFAULT_SENSITIVE_KEYS), 4096);

describe('buildSanitizer', () => {
  it.each(['password', 'Password', 'PASSWORD', 'refresh_token', 'Refresh-Token', 'accessToken', 'tax_id', 'taxId', 'TAX-ID'])(
    'should redact the key %s regardless of case and separators',
    (key) => {
      expect(sanitize({ [key]: 'hunter2', keep: 'ok' })).toEqual({ [key]: REDACTED, keep: 'ok' });
    },
  );

  it('should redact at any depth and inside arrays', () => {
    const out = sanitize({ a: { b: [{ c: { clientSecret: 's3cr3t' } }] } });

    expect(out).toEqual({ a: { b: [{ c: { clientSecret: REDACTED } }] } });
  });

  it('should truncate bodies over the size limit', () => {
    const small = buildSanitizer(new Set(DEFAULT_SENSITIVE_KEYS), 20);

    expect(small({ text: 'x'.repeat(100) })).toEqual({ _truncated: true, _bytes: expect.any(Number) as number });
  });

  it('should return undefined for empty bodies', () => {
    expect(sanitize(undefined)).toBeUndefined();
    expect(sanitize(null)).toBeUndefined();
    expect(sanitize('')).toBeUndefined();
    expect(sanitize(() => 1)).toBeUndefined();
  });

  it('should not mutate its input', () => {
    const input = { password: 'x' };
    sanitize(input);

    expect(input.password).toBe('x');
  });
});

describe('parseSensitiveKeys', () => {
  it('should fall back to the default list when unset or blank', () => {
    expect(parseSensitiveKeys(undefined)).toEqual(new Set(DEFAULT_SENSITIVE_KEYS));
    expect(parseSensitiveKeys('  ')).toEqual(new Set(DEFAULT_SENSITIVE_KEYS));
  });

  it('should accept an override that keeps the mandatory keys, normalising each', () => {
    const keys = parseSensitiveKeys('Password, token,authorization,cookie,tax_id,secret,refresh-token,extra_key');

    expect(keys.has('extrakey')).toBe(true);
    expect(keys.has('refreshtoken')).toBe(true);
  });

  it('should reject an override that drops a mandatory key', () => {
    expect(() => parseSensitiveKeys('password,token')).toThrow('mandatory keys');
  });

  it('should normalise keys', () => {
    expect(normalizeKey('Access-Token_X')).toBe('accesstokenx');
  });
});
