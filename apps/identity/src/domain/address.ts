/** US-B-14: at most 10 saved addresses per account; the message is the one profile.md prescribes for the 422. */
export const MAX_ADDRESSES = 10;
export const ADDRESS_LIMIT_MESSAGE = 'Address limit reached (max 10)';
export const DELETE_DEFAULT_MESSAGE = 'Set another address as default before deleting this one.';
export const ADDRESS_NOT_FOUND_MESSAGE = 'Address not found';

export interface AddressRecord {
  id: string;
  label: string | null;
  recipientName: string;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  stateRegion: string | null;
  postalCode: string;
  countryCode: string;
  isDefault: boolean;
}

/** The writable fields of an address. `isDefault` is deliberately absent: only the set-default route and "first address" decide it. */
export interface AddressFields {
  label: string | null;
  recipientName: string;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  stateRegion: string | null;
  postalCode: string;
  countryCode: string;
}

export type AddressPatch = Partial<AddressFields>;

export type CreateAddressOutcome = { kind: 'CREATED'; address: AddressRecord } | { kind: 'LIMIT_REACHED' };
export type DeleteAddressOutcome = { kind: 'DELETED' } | { kind: 'NOT_FOUND' } | { kind: 'DEFAULT_HAS_SIBLINGS' };
