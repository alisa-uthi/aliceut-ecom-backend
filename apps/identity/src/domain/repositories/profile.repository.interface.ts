import type { AddressFields, AddressPatch, AddressRecord, CreateAddressOutcome, DeleteAddressOutcome } from '../address';
import type { ProfilePatch, ProfileRecord, SwapLogoOutcome } from '../profile';

export type UpdateProfileOutcome = { kind: 'UPDATED'; profile: ProfileRecord } | { kind: 'NOT_B2B' } | { kind: 'NOT_FOUND' };

/** Profile and saved addresses of one user. Every method is scoped by the owner id taken from the token: no method reads another user's row. */
export interface IProfileRepository {
  findProfile(userId: string): Promise<ProfileRecord | null>;
  /** One transaction under the per-user lock; a business field on a non-B2B account is NOT_B2B and nothing is written. */
  updateProfile(userId: string, patch: ProfilePatch, now: Date): Promise<UpdateProfileOutcome>;
  /** Under the per-user lock: B2B check, read the current key, write the new one. Returns the key it replaced. */
  swapLogoKey(userId: string, newKey: string, now: Date): Promise<SwapLogoOutcome>;

  /** Default first, then oldest first. */
  listAddresses(userId: string): Promise<AddressRecord[]>;
  /** Under the per-user lock: count, then insert; the first address of an account becomes the default. */
  createAddress(userId: string, fields: AddressFields, now: Date): Promise<CreateAddressOutcome>;
  /** Null when the id is not one of this user's addresses. */
  updateAddress(userId: string, addressId: string, patch: AddressPatch, now: Date): Promise<AddressRecord | null>;
  /** Null when the id is not one of this user's addresses. One transaction: clear the old default, set the new one. */
  setDefaultAddress(userId: string, addressId: string, now: Date): Promise<AddressRecord | null>;
  deleteAddress(userId: string, addressId: string): Promise<DeleteAddressOutcome>;
}

export const PROFILE_REPOSITORY = Symbol('PROFILE_REPOSITORY');
