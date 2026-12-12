/** The own-profile row of identity.user (profile.md "Get own profile"). */
export interface ProfileRecord {
  id: string;
  email: string;
  fullName: string;
  roles: string[];
  emailVerified: boolean;
  accountType: string;
  status: string;
  preferredCurrency: string | null;
  businessName: string | null;
  /** An object key under logos/{userId}/, never a URL (ADR-0023). */
  businessLogoStorageKey: string | null;
}

/** `undefined` leaves a column alone; `null` clears it (preferredCurrency: back to "Auto"). */
export interface ProfilePatch {
  fullName?: string;
  preferredCurrency?: string | null;
  businessName?: string | null;
}

export type SwapLogoOutcome = { kind: 'SWAPPED'; previousKey: string | null } | { kind: 'NOT_B2B' } | { kind: 'NOT_FOUND' };

export const NOT_B2B_BUSINESS_FIELDS_MESSAGE = 'Business fields require B2B account';
export const NOT_B2B_LOGO_MESSAGE = 'Business logo requires B2B account';
