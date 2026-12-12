import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { lockUser } from './user-lock';
import { MAX_ADDRESSES, type AddressFields, type AddressPatch, type AddressRecord, type CreateAddressOutcome, type DeleteAddressOutcome } from '../domain/address';
import type { ProfilePatch, ProfileRecord, SwapLogoOutcome } from '../domain/profile';
import type { IProfileRepository, UpdateProfileOutcome } from '../domain/repositories/profile.repository.interface';

interface ProfileRow {
  id: string;
  email: string;
  full_name: string;
  roles: string[];
  email_verified: boolean;
  account_type: string;
  status: string;
  preferred_currency: string | null;
  business_name: string | null;
  business_logo_storage_key: string | null;
}

interface AddressRow {
  id: string;
  label: string | null;
  recipient_name: string;
  address_line_1: string;
  address_line_2: string | null;
  city: string;
  state_region: string | null;
  postal_code: string;
  country_code: string;
  is_default: boolean;
}

const PROFILE_COLUMNS = 'id, email, full_name, roles, email_verified, account_type, status, preferred_currency, business_name, business_logo_storage_key';
const ADDRESS_COLUMNS = 'id, label, recipient_name, address_line_1, address_line_2, city, state_region, postal_code, country_code, is_default';

const toProfile = (r: ProfileRow): ProfileRecord => ({
  id: r.id,
  email: r.email,
  fullName: r.full_name,
  roles: r.roles,
  emailVerified: r.email_verified,
  accountType: r.account_type,
  status: r.status,
  preferredCurrency: r.preferred_currency,
  businessName: r.business_name,
  businessLogoStorageKey: r.business_logo_storage_key,
});

const toAddress = (r: AddressRow): AddressRecord => ({
  id: r.id,
  label: r.label,
  recipientName: r.recipient_name,
  addressLine1: r.address_line_1,
  addressLine2: r.address_line_2,
  city: r.city,
  stateRegion: r.state_region,
  postalCode: r.postal_code,
  countryCode: r.country_code,
  isDefault: r.is_default,
});

/** Maps an address patch key to its column. A fixed table: a client key can never become SQL text. */
const ADDRESS_COLUMN_BY_FIELD: Readonly<Record<keyof AddressFields, string>> = {
  label: 'label',
  recipientName: 'recipient_name',
  addressLine1: 'address_line_1',
  addressLine2: 'address_line_2',
  city: 'city',
  stateRegion: 'state_region',
  postalCode: 'postal_code',
  countryCode: 'country_code',
};

/** `UPDATE/DELETE ... RETURNING` yields `[rows, count]` on TypeORM's postgres driver; INSERT/SELECT yield the rows. */
function returnedRows<T>(result: unknown): T[] {
  if (Array.isArray(result) && result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') {
    return result[0] as T[];
  }
  return Array.isArray(result) ? (result as T[]) : [];
}

/**
 * identity schema only. Every value is a bound parameter; column names come from fixed tables. Every write takes the per-user
 * advisory lock first (the same one the session writers take), so two creates cannot both pass the count of 10, and a
 * set-default cannot interleave with a delete or create of the same user. The unique partial index
 * `ux_address_one_default_per_user` is the database's own guarantee behind that.
 *
 * Address bodies are PII: nothing here logs them.
 */
@Injectable()
export class ProfileTypeOrmRepository implements IProfileRepository {
  constructor(private readonly dataSource: DataSource) {}

  async findProfile(userId: string): Promise<ProfileRecord | null> {
    const rows = await this.dataSource.query<ProfileRow[]>(`SELECT ${PROFILE_COLUMNS} FROM identity."user" WHERE id = $1`, [userId]);
    const row = rows[0];
    return row === undefined ? null : toProfile(row);
  }

  async updateProfile(userId: string, patch: ProfilePatch, now: Date): Promise<UpdateProfileOutcome> {
    return this.dataSource.transaction(async (manager): Promise<UpdateProfileOutcome> => {
      await lockUser(manager, userId);
      const found = await manager.query<ProfileRow[]>(`SELECT ${PROFILE_COLUMNS} FROM identity."user" WHERE id = $1 FOR UPDATE`, [userId]);
      const current = found[0];
      if (current === undefined) {
        return { kind: 'NOT_FOUND' };
      }
      const isB2B = current.account_type === 'B2B';
      // A non-null business field on a non-B2B account is refused. `null` means "no business name", which is already what a B2C account
      // reads back, so a client echoing a GET body gets a no-op rather than a 422.
      if (patch.businessName !== undefined && patch.businessName !== null && !isB2B) {
        return { kind: 'NOT_B2B' };
      }
      const sets: string[] = [];
      const params: unknown[] = [userId, now];
      const add = (column: string, value: unknown): void => {
        params.push(value);
        sets.push(`${column} = $${String(params.length)}`);
      };
      if (patch.fullName !== undefined) add('full_name', patch.fullName);
      if (patch.preferredCurrency !== undefined) add('preferred_currency', patch.preferredCurrency);
      if (patch.businessName !== undefined && isB2B) add('business_name', patch.businessName);
      if (sets.length === 0) {
        return { kind: 'UPDATED', profile: toProfile(current) };
      }
      const updated: unknown = await manager.query(`UPDATE identity."user" SET ${sets.join(', ')}, updated_at = $2 WHERE id = $1 RETURNING ${PROFILE_COLUMNS}`, params);
      const row = returnedRows<ProfileRow>(updated)[0];
      return row === undefined ? { kind: 'NOT_FOUND' } : { kind: 'UPDATED', profile: toProfile(row) };
    });
  }

  async swapLogoKey(userId: string, newKey: string, now: Date): Promise<SwapLogoOutcome> {
    return this.dataSource.transaction(async (manager): Promise<SwapLogoOutcome> => {
      await lockUser(manager, userId);
      const found = await manager.query<Array<{ account_type: string; business_logo_storage_key: string | null }>>(
        'SELECT account_type, business_logo_storage_key FROM identity."user" WHERE id = $1 FOR UPDATE',
        [userId],
      );
      const row = found[0];
      if (row === undefined) {
        return { kind: 'NOT_FOUND' };
      }
      if (row.account_type !== 'B2B') {
        return { kind: 'NOT_B2B' };
      }
      await manager.query('UPDATE identity."user" SET business_logo_storage_key = $2, updated_at = $3 WHERE id = $1', [userId, newKey, now]);
      return { kind: 'SWAPPED', previousKey: row.business_logo_storage_key };
    });
  }

  async listAddresses(userId: string): Promise<AddressRecord[]> {
    const rows = await this.dataSource.query<AddressRow[]>(`SELECT ${ADDRESS_COLUMNS} FROM identity.address WHERE user_id = $1 ORDER BY is_default DESC, created_at ASC, id ASC`, [userId]);
    return rows.map(toAddress);
  }

  async createAddress(userId: string, f: AddressFields, now: Date): Promise<CreateAddressOutcome> {
    return this.dataSource.transaction(async (manager): Promise<CreateAddressOutcome> => {
      await lockUser(manager, userId);
      const counts = await manager.query<Array<{ total: number; defaults: number }>>(
        'SELECT count(*)::int AS total, count(*) FILTER (WHERE is_default)::int AS defaults FROM identity.address WHERE user_id = $1',
        [userId],
      );
      const total = counts[0]?.total ?? 0;
      if (total >= MAX_ADDRESSES) {
        return { kind: 'LIMIT_REACHED' };
      }
      // The first address of an account is the default. "No default yet" is the same test while the one-default invariant holds,
      // and also heals an account that somehow has addresses but no default.
      const isDefault = (counts[0]?.defaults ?? 0) === 0;
      const inserted = await manager.query<AddressRow[]>(
        `INSERT INTO identity.address (user_id, label, recipient_name, address_line_1, address_line_2, city, state_region, postal_code, country_code, is_default, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11) RETURNING ${ADDRESS_COLUMNS}`,
        [userId, f.label, f.recipientName, f.addressLine1, f.addressLine2, f.city, f.stateRegion, f.postalCode, f.countryCode, isDefault, now],
      );
      const row = inserted[0];
      if (row === undefined) {
        throw new Error('address insert returned no row');
      }
      return { kind: 'CREATED', address: toAddress(row) };
    });
  }

  async updateAddress(userId: string, addressId: string, patch: AddressPatch, now: Date): Promise<AddressRecord | null> {
    return this.dataSource.transaction(async (manager): Promise<AddressRecord | null> => {
      await lockUser(manager, userId);
      const params: unknown[] = [addressId, userId, now];
      const sets: string[] = [];
      for (const field of Object.keys(ADDRESS_COLUMN_BY_FIELD) as Array<keyof AddressFields>) {
        const value = patch[field];
        if (value !== undefined) {
          params.push(value);
          sets.push(`${ADDRESS_COLUMN_BY_FIELD[field]} = $${String(params.length)}`);
        }
      }
      const sql =
        sets.length === 0
          ? `SELECT ${ADDRESS_COLUMNS} FROM identity.address WHERE id = $1 AND user_id = $2`
          : `UPDATE identity.address SET ${sets.join(', ')}, updated_at = $3 WHERE id = $1 AND user_id = $2 RETURNING ${ADDRESS_COLUMNS}`;
      const row = returnedRows<AddressRow>(await manager.query(sql, sets.length === 0 ? [addressId, userId] : params))[0];
      return row === undefined ? null : toAddress(row);
    });
  }

  async setDefaultAddress(userId: string, addressId: string, now: Date): Promise<AddressRecord | null> {
    return this.dataSource.transaction(async (manager): Promise<AddressRecord | null> => {
      await lockUser(manager, userId);
      const owned = await manager.query<Array<{ id: string }>>('SELECT id FROM identity.address WHERE id = $1 AND user_id = $2 FOR UPDATE', [addressId, userId]);
      if (owned[0] === undefined) {
        return null;
      }
      // Two statements in one transaction: the partial unique index is checked per statement, so the old default is cleared first.
      await manager.query('UPDATE identity.address SET is_default = false, updated_at = $3 WHERE user_id = $1 AND is_default AND id <> $2', [userId, addressId, now]);
      const row = returnedRows<AddressRow>(
        await manager.query(`UPDATE identity.address SET is_default = true, updated_at = $3 WHERE id = $2 AND user_id = $1 RETURNING ${ADDRESS_COLUMNS}`, [userId, addressId, now]),
      )[0];
      return row === undefined ? null : toAddress(row);
    });
  }

  async deleteAddress(userId: string, addressId: string): Promise<DeleteAddressOutcome> {
    return this.dataSource.transaction(async (manager): Promise<DeleteAddressOutcome> => {
      await lockUser(manager, userId);
      const found = await manager.query<Array<{ is_default: boolean }>>('SELECT is_default FROM identity.address WHERE id = $1 AND user_id = $2 FOR UPDATE', [addressId, userId]);
      const row = found[0];
      if (row === undefined) {
        return { kind: 'NOT_FOUND' };
      }
      if (row.is_default) {
        const others = await manager.query<Array<{ n: number }>>('SELECT count(*)::int AS n FROM identity.address WHERE user_id = $1 AND id <> $2', [userId, addressId]);
        if ((others[0]?.n ?? 0) > 0) {
          return { kind: 'DEFAULT_HAS_SIBLINGS' };
        }
      }
      await manager.query('DELETE FROM identity.address WHERE id = $1 AND user_id = $2', [addressId, userId]);
      return { kind: 'DELETED' };
    });
  }
}
