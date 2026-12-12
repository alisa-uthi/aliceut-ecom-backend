import type { DataSource } from 'typeorm';

import { ProfileTypeOrmRepository } from './profile.typeorm-repository';

const NOW = new Date('2026-01-10T00:00:00Z');
const USER = 'u1';
const addressRow = { id: 'a1', label: null, recipient_name: 'R', address_line_1: 'L', address_line_2: null, city: 'C', state_region: null, postal_code: '1', country_code: 'TH', is_default: true };
const userRow = { id: USER, email: 'a@b.c', full_name: 'A', roles: ['BUYER'], email_verified: true, account_type: 'B2B', status: 'ACTIVE', preferred_currency: null, business_name: null, business_logo_storage_key: null };
const FIELDS = { label: null, recipientName: 'R', addressLine1: 'L', addressLine2: null, city: 'C', stateRegion: null, postalCode: '1', countryCode: 'TH' };

/** A DataSource whose transaction hands one scripted `query` to the callback; every call is recorded. */
function build(script: unknown[]): { repo: ProfileTypeOrmRepository; query: jest.Mock } {
  const query = jest.fn().mockImplementation(() => Promise.resolve(script.shift()));
  const manager = { query };
  const dataSource = { query, transaction: (cb: (m: unknown) => Promise<unknown>) => cb(manager) } as unknown as DataSource;
  return { repo: new ProfileTypeOrmRepository(dataSource), query };
}
const sqls = (query: jest.Mock): string[] => query.mock.calls.map((c) => String(c[0]));

describe('ProfileTypeOrmRepository', () => {
  describe('writers take the per-user advisory lock first', () => {
    it.each([
      ['updateProfile', (r: ProfileTypeOrmRepository) => r.updateProfile(USER, { fullName: 'N' }, NOW), [undefined, [userRow], [[userRow], 1]]],
      ['swapLogoKey', (r: ProfileTypeOrmRepository) => r.swapLogoKey(USER, 'k', NOW), [undefined, [{ account_type: 'B2B', business_logo_storage_key: null }], undefined]],
      ['createAddress', (r: ProfileTypeOrmRepository) => r.createAddress(USER, FIELDS, NOW), [undefined, [{ total: 0, defaults: 0 }], [addressRow]]],
      ['updateAddress', (r: ProfileTypeOrmRepository) => r.updateAddress(USER, 'a1', { city: 'X' }, NOW), [undefined, [[addressRow], 1]]],
      ['setDefaultAddress', (r: ProfileTypeOrmRepository) => r.setDefaultAddress(USER, 'a1', NOW), [undefined, [{ id: 'a1' }], undefined, [[addressRow], 1]]],
      ['deleteAddress', (r: ProfileTypeOrmRepository) => r.deleteAddress(USER, 'a1'), [undefined, [{ is_default: false }], undefined]],
    ] as const)('%s', async (_name, run, script) => {
      const { repo, query } = build([...script]);

      await run(repo);

      expect(sqls(query)[0]).toBe('SELECT pg_advisory_xact_lock(hashtext($1))');
      expect(query.mock.calls[0]?.[1]).toEqual([USER]);
    });
  });

  it('should scope every address statement by user_id and bind every value', async () => {
    const { repo, query } = build([undefined, [{ total: 1, defaults: 1 }], [addressRow]]);

    await repo.createAddress(USER, { ...FIELDS, recipientName: "x'); DROP TABLE identity.address;--" }, NOW);

    for (const sql of sqls(query)) expect(sql).not.toContain('DROP TABLE');
    expect(query.mock.calls[2]?.[1]).toContain("x'); DROP TABLE identity.address;--");
  });

  it('should refuse the 11th address without inserting', async () => {
    const { repo, query } = build([undefined, [{ total: 10, defaults: 1 }]]);

    await expect(repo.createAddress(USER, FIELDS, NOW)).resolves.toEqual({ kind: 'LIMIT_REACHED' });
    expect(sqls(query).some((s) => s.startsWith('INSERT'))).toBe(false);
  });

  it('should make the first address the default, and also an address added to an account that has none', async () => {
    const first = build([undefined, [{ total: 0, defaults: 0 }], [addressRow]]);
    await first.repo.createAddress(USER, FIELDS, NOW);
    const healed = build([undefined, [{ total: 3, defaults: 0 }], [addressRow]]);
    await healed.repo.createAddress(USER, FIELDS, NOW);
    const later = build([undefined, [{ total: 3, defaults: 1 }], [addressRow]]);
    await later.repo.createAddress(USER, FIELDS, NOW);

    expect((first.query.mock.calls[2]?.[1] as unknown[])[9]).toBe(true);
    expect((healed.query.mock.calls[2]?.[1] as unknown[])[9]).toBe(true);
    expect((later.query.mock.calls[2]?.[1] as unknown[])[9]).toBe(false);
  });

  it('should only ever set columns from the fixed table, so a client key cannot reach the SQL text', async () => {
    const { repo, query } = build([undefined, [[addressRow], 1]]);

    await repo.updateAddress(USER, 'a1', { city: 'X', is_default: true, 'user_id = user_id --': 'x' } as never, NOW);

    const sql = sqls(query)[1] ?? '';
    const setClause = /SET (.*) WHERE/.exec(sql)?.[1] ?? '';
    expect(setClause).toBe('city = $4, updated_at = $3');
    expect(sql).not.toContain('user_id = user_id');
    expect(sql).toContain('WHERE id = $1 AND user_id = $2');
  });

  it('should read the row, not write, for an update with no changes', async () => {
    const { repo, query } = build([undefined, [addressRow]]);

    await repo.updateAddress(USER, 'a1', {}, NOW);

    expect(sqls(query)[1]).toMatch(/^SELECT/);
  });

  it('should return null for an address that is not the owner\'s', async () => {
    const { repo } = build([undefined, [[], 0]]);
    await expect(repo.updateAddress(USER, 'a1', { city: 'X' }, NOW)).resolves.toBeNull();
    const second = build([undefined, []]);
    await expect(second.repo.setDefaultAddress(USER, 'a1', NOW)).resolves.toBeNull();
  });

  it('should clear the old default BEFORE setting the new one, in one transaction', async () => {
    const { repo, query } = build([undefined, [{ id: 'a1' }], undefined, [[addressRow], 1]]);

    await repo.setDefaultAddress(USER, 'a1', NOW);

    const [, , clear, set] = sqls(query);
    expect(clear).toContain('is_default = false');
    expect(set).toContain('is_default = true');
  });

  it('should refuse to delete a default that has siblings, and delete the only address', async () => {
    const withSiblings = build([undefined, [{ is_default: true }], [{ n: 2 }]]);
    await expect(withSiblings.repo.deleteAddress(USER, 'a1')).resolves.toEqual({ kind: 'DEFAULT_HAS_SIBLINGS' });
    expect(sqls(withSiblings.query).some((s) => s.startsWith('DELETE'))).toBe(false);

    const only = build([undefined, [{ is_default: true }], [{ n: 0 }], undefined]);
    await expect(only.repo.deleteAddress(USER, 'a1')).resolves.toEqual({ kind: 'DELETED' });

    const missing = build([undefined, []]);
    await expect(missing.repo.deleteAddress(USER, 'a1')).resolves.toEqual({ kind: 'NOT_FOUND' });
  });

  it('should refuse a business field for a non-B2B row without writing, and write nothing for an empty patch', async () => {
    const b2c = build([undefined, [{ ...userRow, account_type: 'B2C' }]]);
    await expect(b2c.repo.updateProfile(USER, { businessName: 'X' }, NOW)).resolves.toEqual({ kind: 'NOT_B2B' });
    expect(sqls(b2c.query).some((s) => s.startsWith('UPDATE'))).toBe(false);

    const nullOnB2c = build([undefined, [{ ...userRow, account_type: 'B2C' }]]);
    await expect(nullOnB2c.repo.updateProfile(USER, { businessName: null }, NOW)).resolves.toMatchObject({ kind: 'UPDATED' });
    expect(sqls(nullOnB2c.query).some((s) => s.startsWith('UPDATE'))).toBe(false);

    const mixedOnB2c = build([undefined, [{ ...userRow, account_type: 'B2C' }], [[{ ...userRow, account_type: 'B2C' }], 1]]);
    await mixedOnB2c.repo.updateProfile(USER, { fullName: 'N', businessName: null }, NOW);
    expect(/SET (.*) WHERE/.exec(sqls(mixedOnB2c.query)[2] ?? '')?.[1]).toBe('full_name = $3, updated_at = $2');

    const empty = build([undefined, [userRow]]);
    await expect(empty.repo.updateProfile(USER, {}, NOW)).resolves.toMatchObject({ kind: 'UPDATED' });
    expect(sqls(empty.query).some((s) => s.startsWith('UPDATE'))).toBe(false);

    const gone = build([undefined, []]);
    await expect(gone.repo.updateProfile(USER, { fullName: 'N' }, NOW)).resolves.toEqual({ kind: 'NOT_FOUND' });
  });

  it('should set a currency to NULL (Auto) when asked, and leave unsent columns out of the SET list', async () => {
    const { repo, query } = build([undefined, [userRow], [[userRow], 1]]);

    await repo.updateProfile(USER, { preferredCurrency: null }, NOW);

    const [sql, params] = query.mock.calls[2] as [string, unknown[]];
    expect(/SET (.*) WHERE/.exec(sql)?.[1]).toBe('preferred_currency = $3, updated_at = $2');
    expect(params).toEqual([USER, NOW, null]);
  });

  it('should refuse a logo swap for a non-B2B or missing user, and report the replaced key', async () => {
    await expect(build([undefined, [{ account_type: 'B2C', business_logo_storage_key: null }]]).repo.swapLogoKey(USER, 'k', NOW)).resolves.toEqual({ kind: 'NOT_B2B' });
    await expect(build([undefined, []]).repo.swapLogoKey(USER, 'k', NOW)).resolves.toEqual({ kind: 'NOT_FOUND' });
    const swapped = build([undefined, [{ account_type: 'B2B', business_logo_storage_key: 'old' }], undefined]);
    await expect(swapped.repo.swapLogoKey(USER, 'new', NOW)).resolves.toEqual({ kind: 'SWAPPED', previousKey: 'old' });
    expect(swapped.query.mock.calls[2]?.[1]).toEqual([USER, 'new', NOW]);
  });

  it('should read the profile and list addresses default first', async () => {
    const { repo, query } = build([[userRow], [addressRow], []]);

    await expect(repo.findProfile(USER)).resolves.toMatchObject({ id: USER, accountType: 'B2B', businessLogoStorageKey: null });
    await expect(repo.listAddresses(USER)).resolves.toEqual([expect.objectContaining({ id: 'a1', isDefault: true })]);
    await expect(repo.findProfile('nobody')).resolves.toBeNull();
    expect(sqls(query)[1]).toContain('ORDER BY is_default DESC, created_at ASC');
  });
});
