import { StreamableFile } from '@nestjs/common';


import {
  buildSanitizer,
  DEFAULT_SENSITIVE_KEYS,
  MAX_SANITIZE_DEPTH,
  normalizeKey,
  parseSensitiveKeys,
  REDACTED,
} from './log-sanitizer';
import { maskUrl } from './mask-url';
import { Money } from '../money/money.vo';

const keys = new Set(DEFAULT_SENSITIVE_KEYS);
const sanitize = buildSanitizer(keys, 4096);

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
    const small = buildSanitizer(keys, 20);

    expect(small({ text: 'x'.repeat(100) })).toEqual({ _truncated: true, _bytes: expect.any(Number) as number });
  });

  it('should measure bytes, not characters', () => {
    // 30 two-byte characters serialise to 60 bytes plus the JSON wrapper: over a 50-byte limit
    // although only 30 characters long.
    const out = buildSanitizer(keys, 50)({ t: 'é'.repeat(30) });

    expect(out).toMatchObject({ _truncated: true });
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

  describe('never throws (logging must not fail a response)', () => {
    it('should survive a Money in the body, whose toJSON throws by design', () => {
      expect(sanitize({ total: Money.of('1', 'USD') })).toEqual({ _unserializable: true });
    });

    it('should survive a circular reference', () => {
      const body: Record<string, unknown> = { a: 1 };
      body['self'] = body;

      expect(sanitize(body)).toEqual({ _unserializable: true });
    });

    it('should survive a BigInt', () => {
      expect(sanitize({ n: BigInt(10) })).toEqual({ _unserializable: true });
    });
  });

  describe('cheap checks before stringify', () => {
    it('should summarise a Buffer without serialising it', () => {
      expect(sanitize(Buffer.alloc(10_000))).toEqual({ _omitted: 'binary', _bytes: 10_000 });
    });

    it('should summarise a StreamableFile', () => {
      expect(sanitize(new StreamableFile(Buffer.from('x')))).toEqual({ _omitted: 'binary', _bytes: 0 });
    });

    it('should truncate a huge array without walking it', () => {
      const out = buildSanitizer(keys, 4096)(new Array<number>(5000).fill(1));

      expect(out).toEqual({ _truncated: true, _items: 5000 });
    });

    it('should accept an array of 4080 bytes and truncate one just over the limit', () => {
      // n single-digit items serialise to 2n + 1 bytes ("[" + n digits + n-1 commas + "]").
      const fits = buildSanitizer(keys, 4096)(new Array<number>(2039).fill(1));
      const justOver = buildSanitizer(keys, 4096)(new Array<number>(2048).fill(1));
      const over = buildSanitizer(keys, 4096)(new Array<number>(2049).fill(1));

      expect(Array.isArray(fits)).toBe(true);
      // 2048 items pass the cheap count check and are caught by the exact byte count (4097).
      expect(justOver).toEqual({ _truncated: true, _bytes: 4097 });
      // 2049 items are rejected by the cheap check without being serialised.
      expect(over).toEqual({ _truncated: true, _items: 2049 });
    });

    it('should truncate by serialised bytes when the array passes the cheap item-count check', () => {
      // 1500 three-digit items: 1500 * 2 < 4096 passes the item check, but 1500 * 4 > 4096 bytes.
      const out = buildSanitizer(keys, 4096)(new Array<number>(1500).fill(111));

      expect(out).toMatchObject({ _truncated: true, _bytes: expect.any(Number) as number });
    });
  });

  describe('depth cap', () => {
    const nest = (depth: number): Record<string, unknown> => {
      let node: Record<string, unknown> = { leaf: true };
      for (let i = 0; i < depth; i += 1) {
        node = { child: node };
      }
      return node;
    };

    it('should replace nesting deeper than the cap with a marker, not walk it', () => {
      const out = JSON.stringify(sanitize(nest(MAX_SANITIZE_DEPTH + 20)));

      expect(out).toContain('[MaxDepth]');
      expect(out).not.toContain('leaf');
    });

    it('should leave shallow bodies untouched', () => {
      expect(sanitize(nest(3))).toEqual(nest(3));
    });

    it('should still redact at the deepest permitted level', () => {
      let node: Record<string, unknown> = { password: 'p' };
      for (let i = 0; i < MAX_SANITIZE_DEPTH - 2; i += 1) {
        node = { child: node };
      }

      expect(JSON.stringify(sanitize(node))).not.toContain('"p"');
    });

    it('should handle a deeply nested array of 4080 bytes within the limit', () => {
      let node: unknown = 1;
      for (let i = 0; i < 2000; i += 1) {
        node = [node];
      }

      expect(() => sanitize(node)).not.toThrow();
    });
  });
});

describe('normalizeKey', () => {
  it('should normalise and memoise', () => {
    expect(normalizeKey('Access-Token_X')).toBe('accesstokenx');
    expect(normalizeKey('Access-Token_X')).toBe('accesstokenx');
  });

  it('should keep working after the bounded cache fills and resets', () => {
    for (let i = 0; i < 1500; i += 1) {
      normalizeKey(`Key_${i}`);
    }

    expect(normalizeKey('Key_7')).toBe('key7');
  });
});

describe('parseSensitiveKeys', () => {
  it('should fall back to the default list when unset or blank', () => {
    expect(parseSensitiveKeys(undefined)).toEqual(new Set(DEFAULT_SENSITIVE_KEYS));
    expect(parseSensitiveKeys('  ')).toEqual(new Set(DEFAULT_SENSITIVE_KEYS));
  });

  it('should accept an override that keeps the mandatory keys, normalising each', () => {
    const parsed = parseSensitiveKeys('Password, token,authorization,cookie,tax_id,secret,refresh-token,verification_token,code,extra_key');

    expect(parsed.has('extrakey')).toBe(true);
    expect(parsed.has('refreshtoken')).toBe(true);
  });

  it.each(['verificationToken', 'verification_token', 'code', 'codeVerifier', 'code_challenge'])('should redact the one-time credential key %s in a logged body', (key) => {
    expect(sanitize({ [key]: 'x'.repeat(64), keep: 'ok' })).toEqual({ [key]: REDACTED, keep: 'ok' });
  });

  it.each(['newPassword', 'currentPassword', 'resetToken', 'reset_token', 'token', 'password'])('should redact the password-flow key %s by default', (key) => {
    expect(sanitize({ [key]: 'secret-value', keep: 'ok' })).toEqual({ [key]: REDACTED, keep: 'ok' });
  });

  it.each(['recipientName', 'recipient_name', 'addressLine1', 'address_line_2', 'city', 'stateRegion', 'postalCode', 'postal_code', 'countryCode', 'phone', 'label', 'fullName', 'full_name', 'businessName', 'businessLogoUrl', 'email', 'Email', 'x-amz-signature', 'X-Amz-Credential', 'x-amz-security-token'])(
    'should redact the address and logo-URL key %s by default (PII and a bearer URL never reach a log line)',
    (key) => {
      expect(sanitize({ [key]: '221B Baker Street', keep: 'ok' })).toEqual({ [key]: REDACTED, keep: 'ok' });
      expect(sanitize({ data: [{ [key]: 'x' }] })).toEqual({ data: [{ [key]: REDACTED }] });
    },
  );

  it.each(['verificationtoken', 'code'])('should refuse an override that drops the mandatory key %s', (dropped) => {
    const all = ['password', 'token', 'authorization', 'cookie', 'taxid', 'secret', 'refreshtoken', 'verificationtoken', 'code'].filter((k) => k !== dropped);

    expect(() => parseSensitiveKeys(all.join(','))).toThrow('mandatory keys');
  });

  it('should reject an override that drops a mandatory key', () => {
    expect(() => parseSensitiveKeys('password,token')).toThrow('mandatory keys');
  });
});

describe('maskUrl', () => {
  it('should leave a URL without a query string alone', () => {
    expect(maskUrl('/api/v1/orders', keys)).toBe('/api/v1/orders');
    expect(maskUrl(undefined, keys)).toBeUndefined();
  });

  it('should mask the OAuth code and any configured sensitive key, case and separator insensitively', () => {
    const out = maskUrl('/auth/callback?code=abc&state=xyz&q=shoes&Refresh_Token=r&page=2', keys);

    expect(out).toBe('/auth/callback?code=[Redacted]&state=[Redacted]&q=shoes&Refresh_Token=[Redacted]&page=2');
  });

  it('should mask a percent-encoded parameter name and tolerate a bad escape', () => {
    expect(maskUrl('/x?%63ode=abc&%E0%A4%A=1', keys)).toBe('/x?%63ode=[Redacted]&%E0%A4%A=1');
  });

  it('should keep a valueless parameter', () => {
    expect(maskUrl('/x?flag&token=t', keys)).toBe('/x?flag&token=[Redacted]');
  });
});
